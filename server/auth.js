'use strict';
/* 인증 서비스: 가입 신청 · 로그인 · 세션 · 비밀번호 · 관리자 승인/차단 · 감사 로그
 * 기획서 §5-1, §5-2 / DB: users, sessions, audit_log
 *
 * 보안 규칙
 * - 비밀번호: scrypt (N=2^15, r=8, p=1, 32바이트), 솔트 16바이트, 비교는 timingSafeEqual
 * - 세션 토큰: 32바이트 난수(base64url)를 쿠키로, DB에는 SHA-256 해시만
 * - 존재하지 않는 아이디로 로그인해도 같은 시간이 걸리도록 더미 해시를 검증
 * - 5회 연속 실패 → 15분 잠금
 * - 비밀번호/토큰은 로그·감사 로그에 절대 남기지 않음
 */
const crypto = require('node:crypto');
const { tx } = require('./db');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };
const MEMBER_SESSION_MS = 30 * 24 * 3600_000;
const ADMIN_SESSION_MS = 12 * 3600_000;
const SLIDE_AFTER_MS = 3600_000;          // 회원 세션은 1시간 이상 지나 사용하면 만료 연장
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60_000;
const MAX_PENDING = 50;

const RE_LOGIN = /^[a-z0-9]{4,20}$/;
const RE_NICK = /^[가-힣a-zA-Z0-9_]{2,12}$/;

const validLoginId = (s) => typeof s === 'string' && RE_LOGIN.test(s);
const validNickname = (s) => typeof s === 'string' && RE_NICK.test(s);
function passwordProblem(pw, loginId) {
  if (typeof pw !== 'string' || pw.length < 10) return 'password_too_short';
  if (pw.length > 128) return 'password_too_long';
  if (loginId && pw.toLowerCase() === String(loginId).toLowerCase()) return 'password_same_as_id';
  return null;
}

function scryptAsync(pw, salt, o = SCRYPT) {
  return new Promise((res, rej) => crypto.scrypt(pw, salt, o.keylen, { N: o.N, r: o.r, p: o.p, maxmem: o.maxmem }, (e, k) => (e ? rej(e) : res(k))));
}
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(pw, salt);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}
async function verifyPassword(pw, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, keyB64] = parts;
  const want = Buffer.from(keyB64, 'base64');
  const got = await scryptAsync(String(pw), Buffer.from(saltB64, 'base64'), { N: +N, r: +r, p: +p, keylen: want.length, maxmem: SCRYPT.maxmem });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
const ipPrefix = (ip) => {
  const s = String(ip || '').replace(/^::ffff:/, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)\.\d+$/);
  return m ? `${m[1]}.${m[2]}.${m[3]}.0/24` : s.split(':').slice(0, 3).join(':') + '::/48';
};
const publicUser = (u) => u && ({ id: u.id, loginId: u.login_id, nickname: u.nickname, role: u.role, status: u.status, mustChangePassword: !!u.must_change_password });

class Auth {
  constructor(db, { now = Date.now, log = () => {} } = {}) {
    this.db = db;
    this.now = now;
    this.log = log;
    this.revokeListeners = [];
    this.dummyHash = null;
    const q = (sql) => db.prepare(sql);
    this.q = {
      userById: q('SELECT * FROM users WHERE id = ?'),
      userByLogin: q('SELECT * FROM users WHERE login_id = ?'),
      userByNick: q('SELECT id FROM users WHERE nickname = ?'),
      countPending: q("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'"),
      countAdmins: q("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'"),
      insertUser: q(`INSERT INTO users (login_id, nickname, password_hash, role, status, signup_ip, created_at, approved_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      loginFail: q('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?'),
      loginOk: q('UPDATE users SET failed_logins = 0, locked_until = NULL, last_seen_at = ? WHERE id = ?'),
      setStatus: q('UPDATE users SET status = ?, approved_by = COALESCE(?, approved_by), approved_at = COALESCE(?, approved_at) WHERE id = ?'),
      setPassword: q('UPDATE users SET password_hash = ?, must_change_password = ?, failed_logins = 0, locked_until = NULL WHERE id = ?'),
      touchUser: q('UPDATE users SET last_seen_at = ? WHERE id = ?'),
      insertSession: q(`INSERT INTO sessions (user_id, token_hash, csrf_token, created_at, expires_at, last_seen_at, user_agent)
                        VALUES (?, ?, ?, ?, ?, ?, ?)`),
      sessionByHash: q('SELECT * FROM sessions WHERE token_hash = ?'),
      slideSession: q('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?'),
      revokeSession: q('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
      revokeUserSessions: q('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'),
      purgeSessions: q('DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?'),
      purgeAudit: q('DELETE FROM audit_log WHERE created_at < ?'),
      audit: q('INSERT INTO audit_log (actor_user_id, target_user_id, event, ip, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    };
  }

  /* 세션이 폐기되면 열린 WebSocket을 끊기 위해 알림 */
  onRevoke(fn) { this.revokeListeners.push(fn); }
  emitRevoke(userId) { for (const fn of this.revokeListeners) { try { fn(userId); } catch (e) { this.log('revoke listener 오류', e); } } }

  audit(event, { actor = null, target = null, ip = null, detail = null } = {}) {
    this.q.audit.run(actor, target, event, ip, detail ? JSON.stringify(detail) : null, this.now());
  }

  getUser(id) { return this.q.userById.get(id) || null; }

  /* ───── 가입 신청 → pending ───── */
  async signup({ loginId, password, nickname }, ip) {
    loginId = typeof loginId === 'string' ? loginId.trim().toLowerCase() : loginId;
    nickname = typeof nickname === 'string' ? nickname.trim() : nickname;
    if (!validLoginId(loginId)) return { error: 'invalid_login_id' };
    if (!validNickname(nickname)) return { error: 'invalid_nickname' };
    const pp = passwordProblem(password, loginId);
    if (pp) return { error: pp };
    if (this.q.countPending.get().n >= MAX_PENDING) return { error: 'signup_closed' };
    const hash = await hashPassword(password);
    // 해시 계산 중 다른 요청이 같은 이름을 가져갔을 수 있으므로 계산 뒤에 확인
    if (this.q.userByLogin.get(loginId) || this.q.userByNick.get(nickname)) return { error: 'taken' };
    const r = this.q.insertUser.run(loginId, nickname, hash, 'member', 'pending', ipPrefix(ip), this.now(), null);
    const id = Number(r.lastInsertRowid);
    this.audit('signup', { actor: id, target: id, ip });
    return { ok: true, user: publicUser(this.getUser(id)) };
  }

  /* ───── 관리자 생성 (CLI 전용) ───── */
  async createAdmin({ loginId, password, nickname }) {
    loginId = String(loginId || '').trim().toLowerCase();
    if (!validLoginId(loginId)) return { error: 'invalid_login_id' };
    if (!validNickname(nickname)) return { error: 'invalid_nickname' };
    const pp = passwordProblem(password, loginId);
    if (pp) return { error: pp };
    if (this.q.countAdmins.get().n > 0) return { error: 'admin_exists' };
    if (this.q.userByLogin.get(loginId) || this.q.userByNick.get(nickname)) return { error: 'taken' };
    const hash = await hashPassword(password);
    const t = this.now();
    const r = this.q.insertUser.run(loginId, nickname, hash, 'admin', 'active', null, t, t);
    const id = Number(r.lastInsertRowid);
    this.audit('admin_create', { actor: id, target: id });
    return { ok: true, user: publicUser(this.getUser(id)) };
  }

  /* ───── 로그인 ───── */
  async login({ loginId, password }, ip, userAgent) {
    const id = typeof loginId === 'string' ? loginId.trim().toLowerCase() : '';
    const u = validLoginId(id) ? this.q.userByLogin.get(id) : null;
    if (!this.dummyHash) this.dummyHash = await hashPassword(crypto.randomBytes(16).toString('hex'));
    const ok = await verifyPassword(typeof password === 'string' ? password : '', u ? u.password_hash : this.dummyHash);
    const t = this.now();
    if (!u) { this.audit('login_fail', { ip, detail: { reason: 'no_user' } }); return { error: 'invalid_credentials' }; }
    if (u.locked_until && u.locked_until > t) { this.audit('login_fail', { target: u.id, ip, detail: { reason: 'locked' } }); return { error: 'locked', retryAt: u.locked_until }; }
    if (!ok) {
      const fails = u.failed_logins + 1;
      const lock = fails >= LOCK_AFTER;
      this.q.loginFail.run(lock ? 0 : fails, lock ? t + LOCK_MS : null, u.id);
      this.audit(lock ? 'login_locked' : 'login_fail', { target: u.id, ip, detail: { reason: 'bad_password' } });
      return { error: 'invalid_credentials' };
    }
    if (u.status !== 'active') {
      this.audit('login_fail', { target: u.id, ip, detail: { reason: u.status } });
      return { error: 'account_' + u.status };   // account_pending | account_rejected | account_banned
    }
    this.q.loginOk.run(t, u.id);
    const s = this.createSession(u, userAgent);
    this.audit('login_ok', { actor: u.id, target: u.id, ip });
    return { ok: true, token: s.token, csrf: s.csrf, expiresAt: s.expiresAt, user: publicUser(this.getUser(u.id)) };
  }

  createSession(u, userAgent) {
    const token = newToken(), csrf = newToken();
    const t = this.now();
    const expiresAt = t + (u.role === 'admin' ? ADMIN_SESSION_MS : MEMBER_SESSION_MS);
    this.q.insertSession.run(u.id, sha256(token), csrf, t, expiresAt, t, userAgent ? String(userAgent).slice(0, 200) : null);
    return { token, csrf, expiresAt };
  }

  /* 쿠키 토큰 → { user, session } | null. active 사용자만 통과 */
  validateSession(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const s = this.q.sessionByHash.get(sha256(token));
    const t = this.now();
    if (!s || s.revoked_at || s.expires_at <= t) return null;
    const u = this.getUser(s.user_id);
    if (!u || u.status !== 'active') return null;
    if (u.role !== 'admin' && t - s.last_seen_at > SLIDE_AFTER_MS) {
      s.expires_at = t + MEMBER_SESSION_MS;
      s.last_seen_at = t;
      this.q.slideSession.run(t, s.expires_at, s.id);
      this.q.touchUser.run(t, u.id);
    }
    return { user: u, session: s };
  }

  logout(token) {
    const s = typeof token === 'string' ? this.q.sessionByHash.get(sha256(token)) : null;
    if (!s) return;
    this.q.revokeSession.run(this.now(), s.id);
    this.audit('logout', { actor: s.user_id, target: s.user_id });
  }

  revokeAll(userId) {
    this.q.revokeUserSessions.run(this.now(), userId);
    this.emitRevoke(userId);
  }

  /* 본인 비밀번호 변경 → 모든 세션 폐기 후 새 세션 발급 */
  async changePassword(userId, current, next, userAgent) {
    const u = this.getUser(userId);
    if (!u || u.status !== 'active') return { error: 'not_allowed' };
    if (!(await verifyPassword(typeof current === 'string' ? current : '', u.password_hash))) return { error: 'invalid_credentials' };
    const pp = passwordProblem(next, u.login_id);
    if (pp) return { error: pp };
    if (await verifyPassword(next, u.password_hash)) return { error: 'password_unchanged' };
    const hash = await hashPassword(next);
    tx(this.db, () => { this.q.setPassword.run(hash, 0, u.id); this.q.revokeUserSessions.run(this.now(), u.id); });
    this.emitRevoke(u.id);
    this.audit('password_change', { actor: u.id, target: u.id });
    const s = this.createSession(this.getUser(u.id), userAgent);
    return { ok: true, token: s.token, csrf: s.csrf, expiresAt: s.expiresAt };
  }

  /* ───── 관리자 조치 (관리자 API·CLI에서 사용) ───── */
  adminCheck(adminId, targetId) {
    const a = this.getUser(adminId);
    if (!a || a.role !== 'admin' || a.status !== 'active') return { error: 'forbidden' };
    const t = this.getUser(targetId);
    if (!t) return { error: 'not_found' };
    if (t.role === 'admin') return { error: 'target_is_admin' };   // 관리자 계정은 상태 변경 불가
    return { a, t };
  }
  setStatus(adminId, targetId, status, event, ip) {
    const c = this.adminCheck(adminId, targetId);
    if (c.error) return c;
    const stamp = event === 'approve' || event === 'reject';
    this.q.setStatus.run(status, stamp ? adminId : null, stamp ? this.now() : null, targetId);
    if (status !== 'active') this.revokeAll(targetId);
    this.audit(event, { actor: adminId, target: targetId, ip });
    return { ok: true, user: publicUser(this.getUser(targetId)) };
  }
  // 권한 확인(adminCheck)을 대상 상태 확인보다 먼저 한다 — 권한 없는 사람에게 대상 상태를 알려주지 않음
  approve(adminId, targetId, ip) {
    const c = this.adminCheck(adminId, targetId);
    if (c.error) return c;
    if (!['pending', 'rejected'].includes(c.t.status)) return { error: 'bad_state' };
    return this.setStatus(adminId, targetId, 'active', 'approve', ip);
  }
  reject(adminId, targetId, ip) {
    const c = this.adminCheck(adminId, targetId);
    if (c.error) return c;
    if (c.t.status !== 'pending') return { error: 'bad_state' };
    return this.setStatus(adminId, targetId, 'rejected', 'reject', ip);
  }
  ban(adminId, targetId, ip) { return this.setStatus(adminId, targetId, 'banned', 'ban', ip); }
  unban(adminId, targetId, ip) {
    const c = this.adminCheck(adminId, targetId);
    if (c.error) return c;
    if (c.t.status !== 'banned') return { error: 'bad_state' };
    return this.setStatus(adminId, targetId, 'active', 'unban', ip);
  }
  forceLogout(adminId, targetId, ip) {
    const c = this.adminCheck(adminId, targetId);
    if (c.error) return c;
    this.revokeAll(targetId);
    this.audit('force_logout', { actor: adminId, target: targetId, ip });
    return { ok: true };
  }
  /* 임시 비밀번호 발급: 화면에 한 번만 보여주고, 다음 로그인 때 변경 강제 */
  async tempPassword(adminId, targetId, ip) {
    const c = this.adminCheck(adminId, targetId);
    if (c.error) return c;
    const temp = crypto.randomBytes(9).toString('base64url');   // 12자
    const hash = await hashPassword(temp);
    tx(this.db, () => { this.q.setPassword.run(hash, 1, targetId); this.q.revokeUserSessions.run(this.now(), targetId); });
    this.emitRevoke(targetId);
    this.audit('temp_password', { actor: adminId, target: targetId, ip });
    return { ok: true, tempPassword: temp };
  }

  /* 관리자 비밀번호 재설정 (서버 CLI 전용 — 웹에 노출하지 않음) */
  async resetAdminPassword(loginId, password) {
    const u = this.q.userByLogin.get(String(loginId || '').trim().toLowerCase());
    if (!u || u.role !== 'admin') return { error: 'not_found' };
    const pp = passwordProblem(password, u.login_id);
    if (pp) return { error: pp };
    const hash = await hashPassword(password);
    tx(this.db, () => { this.q.setPassword.run(hash, 0, u.id); this.q.revokeUserSessions.run(this.now(), u.id); });
    this.emitRevoke(u.id);
    this.audit('admin_password_reset', { actor: u.id, target: u.id });
    return { ok: true };
  }

  /* 보관 정책 정리 (하루 1회) */
  purge() {
    const t = this.now();
    this.q.purgeSessions.run(t - 30 * 24 * 3600_000, t - 30 * 24 * 3600_000);
    this.q.purgeAudit.run(t - 365 * 24 * 3600_000);
  }
}

module.exports = { Auth, publicUser, hashPassword, verifyPassword, validLoginId, validNickname, passwordProblem, sha256, ipPrefix };
