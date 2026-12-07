'use strict';
/* 관리자 API (/api/admin/*) — 기획서 §6
 *
 * 보안: Caddy 앞단(forward_auth ?role=admin) 확인과 별개로, 요청마다 서버가 세션의 역할을 다시 확인한다.
 *       상태를 바꾸는 요청(POST)은 index.js 의 Origin·JSON·CSRF 검사를 통과한 뒤에만 여기로 온다.
 *
 *   GET  /api/admin/summary                    대시보드 숫자
 *   GET  /api/admin/users?status=&q=           회원 목록 (status: pending|active|rejected|banned|all)
 *   POST /api/admin/users/:id/:action          approve | reject | ban | unban | logout | temp-password
 *   GET  /api/admin/rooms                      열린 방 목록
 *   POST /api/admin/rooms/:id/close            방 강제 종료
 *   GET  /api/admin/audit?event=&user=&before=&limit=   보안 로그 (최신순, before = 이 id 보다 오래된 것)
 */
const { ipPrefix } = require('./auth');

const USER_ACTIONS = new Set(['approve', 'reject', 'ban', 'unban', 'logout', 'temp-password']);
const STATUSES = new Set(['pending', 'active', 'rejected', 'banned']);
const AUDIT_EVENT_RE = /^[a-z_]{1,40}$/;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const DAY = 24 * 3600_000;
// 이미 대역으로 저장된 값(예: 가입 IP)은 그대로, 원본 IP면 대역으로
const asPrefix = (ip) => (!ip ? null : ip.includes('/') ? ip : ipPrefix(ip));

function createAdminApi({ auth, hub, db, now = Date.now }) {
  const q = (sql) => db.prepare(sql);
  const Q = {
    users: q(`SELECT u.id, u.login_id, u.nickname, u.role, u.status, u.must_change_password, u.failed_logins, u.locked_until,
                     u.signup_ip, u.created_at, u.approved_at, u.last_seen_at, a.nickname AS approved_by_nick
              FROM users u LEFT JOIN users a ON a.id = u.approved_by
              WHERE (?1 = 'all' OR u.status = ?1)
                AND (?2 = '' OR u.login_id LIKE ?2 ESCAPE '\\' OR u.nickname LIKE ?2 ESCAPE '\\')
              ORDER BY CASE u.status WHEN 'pending' THEN 0 ELSE 1 END, u.created_at DESC LIMIT 500`),
    counts: q('SELECT status, COUNT(*) AS n FROM users GROUP BY status'),
    eventsSince: q('SELECT event, COUNT(*) AS n FROM audit_log WHERE created_at >= ? GROUP BY event'),
    audit: q(`SELECT l.id, l.event, l.ip, l.detail_json, l.created_at, l.actor_user_id, l.target_user_id,
                     a.nickname AS actor_nick, t.nickname AS target_nick, t.login_id AS target_login
              FROM audit_log l LEFT JOIN users a ON a.id = l.actor_user_id LEFT JOIN users t ON t.id = l.target_user_id
              WHERE (?1 = '' OR l.event = ?1)
                AND (?2 = 0 OR l.actor_user_id = ?2 OR l.target_user_id = ?2)
                AND (?3 = 0 OR l.id < ?3)
              ORDER BY l.id DESC LIMIT ?4`),
    nick: q('SELECT nickname FROM users WHERE id = ?'),
  };

  const userRow = (u) => ({
    id: u.id, loginId: u.login_id, nickname: u.nickname, role: u.role, status: u.status,
    mustChangePassword: !!u.must_change_password, failedLogins: u.failed_logins,
    lockedUntil: u.locked_until && u.locked_until > now() ? u.locked_until : null,
    signupIp: asPrefix(u.signup_ip),     // 대역만 표시
    createdAt: u.created_at, approvedAt: u.approved_at, approvedBy: u.approved_by_nick || null, lastSeenAt: u.last_seen_at,
    online: hub.connCount(u.id) > 0,
  });

  /* 반환: { status, body } 또는 null(해당 경로 아님) */
  async function handle(method, pathname, url, s, body, ip) {
    if (!pathname.startsWith('/api/admin/')) return null;
    // 역할 재확인 (세션은 호출 전에 확인됨)
    if (s.user.role !== 'admin' || s.user.status !== 'active') {
      auth.audit('admin_denied', { actor: s.user.id, ip, detail: { path: pathname.slice(0, 60) } });
      return { status: 403, body: { error: 'forbidden' } };
    }
    const parts = pathname.split('/').slice(3);   // ['users', '12', 'approve']
    const me = s.user.id;

    if (method === 'GET' && parts[0] === 'summary' && parts.length === 1) {
      const counts = { pending: 0, active: 0, rejected: 0, banned: 0 };
      for (const r of Q.counts.all()) counts[r.status] = Number(r.n);
      const ev = {};
      for (const r of Q.eventsSince.all(now() - DAY)) ev[r.event] = Number(r.n);
      const rooms = hub.listRooms();
      return { status: 200, body: {
        users: counts, online: hub.onlineCount(),
        rooms: { open: rooms.length, playing: rooms.filter((r) => r.status === 'playing').length },
        last24h: { loginOk: ev.login_ok || 0, loginFail: ev.login_fail || 0, locked: ev.login_locked || 0, rateLimited: ev.rate_limited || 0,
          signup: ev.signup || 0, adminDenied: ev.admin_denied || 0 },
      } };
    }

    if (method === 'GET' && parts[0] === 'users' && parts.length === 1) {
      const st = url.searchParams.get('status') || 'all';
      if (st !== 'all' && !STATUSES.has(st)) return { status: 400, body: { error: 'bad_status' } };
      const term = String(url.searchParams.get('q') || '').slice(0, 20);
      const like = term ? '%' + term.replace(/[\\%_]/g, (c) => '\\' + c) + '%' : '';
      return { status: 200, body: { users: Q.users.all(st, like).map(userRow) } };
    }

    if (method === 'POST' && parts[0] === 'users' && parts.length === 3) {
      const id = /^\d{1,10}$/.test(parts[1]) ? Number(parts[1]) : 0;
      const action = parts[2];
      if (!id || !USER_ACTIONS.has(action)) return { status: 404, body: { error: 'not_found' } };
      if (id === me) return { status: 400, body: { error: 'self' } };
      let r;
      switch (action) {
        case 'approve': r = auth.approve(me, id, ip); break;
        case 'reject': r = auth.reject(me, id, ip); break;
        case 'ban': r = auth.ban(me, id, ip); if (r.ok) hub.removeUserFromRooms(id); break;
        case 'unban': r = auth.unban(me, id, ip); break;
        case 'logout': r = auth.forceLogout(me, id, ip); break;
        case 'temp-password': r = await auth.tempPassword(me, id, ip); break;
      }
      if (r.error) return { status: r.error === 'not_found' ? 404 : 400, body: { error: r.error } };
      return { status: 200, body: r };
    }

    if (method === 'GET' && parts[0] === 'rooms' && parts.length === 1) {
      const rooms = hub.listRooms().map((r) => Object.assign(r, { hostNickname: (Q.nick.get(r.hostUserId) || {}).nickname || '?' }));
      return { status: 200, body: { rooms } };
    }

    if (method === 'POST' && parts[0] === 'rooms' && parts.length === 3 && parts[2] === 'close') {
      if (!ROOM_ID_RE.test(parts[1])) return { status: 404, body: { error: 'room_not_found' } };
      const err = hub.closeRoom(parts[1], 'admin');
      if (err) return { status: 404, body: { error: err } };
      auth.audit('room_close', { actor: me, ip, detail: { room: parts[1] } });
      return { status: 200, body: { ok: true } };
    }

    if (method === 'GET' && parts[0] === 'audit' && parts.length === 1) {
      const event = String(url.searchParams.get('event') || '');
      if (event && !AUDIT_EVENT_RE.test(event)) return { status: 400, body: { error: 'bad_event' } };
      const user = /^\d{1,10}$/.test(url.searchParams.get('user') || '') ? Number(url.searchParams.get('user')) : 0;
      const before = /^\d{1,12}$/.test(url.searchParams.get('before') || '') ? Number(url.searchParams.get('before')) : 0;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      const rows = Q.audit.all(event, user, before, limit).map((l) => {
        let detail = null;
        try { detail = l.detail_json ? JSON.parse(l.detail_json) : null; } catch (e) { /* 무시 */ }
        // 방 ID 는 초대 링크와 같으므로 로그에는 앞 6자만
        if (detail) for (const k of ['room', 'roomId']) if (typeof detail[k] === 'string') detail[k] = detail[k].slice(0, 6) + '…';
        return { id: l.id, event: l.event, ip: asPrefix(l.ip), detail, at: l.created_at,
          actor: l.actor_user_id ? { id: l.actor_user_id, nickname: l.actor_nick } : null,
          target: l.target_user_id ? { id: l.target_user_id, nickname: l.target_nick, loginId: l.target_login } : null };
      });
      return { status: 200, body: { events: rows } };
    }

    return { status: 404, body: { error: 'not_found' } };
  }

  return { handle };
}

module.exports = { createAdminApi };
