'use strict';
/* 연결·방 관리: WebSocket 메시지를 검증해 해당 방으로 전달한다.
 * - 연결(conn) = { id, user:{id,nickname,role}, ip, send(obj), close(code, reason), roomId }
 * - 한 연결은 한 번에 한 방에만 들어가 있다. 다른 방에 들어가면 이전 방에서는 "연결 끊김"으로 처리
 * - 한 사람은 모든 방을 통틀어 좌석 하나만 가질 수 있다
 */
const { Room } = require('./room');
const { normalizeConfig, normalizeName, newRoomId, blankSeat, CONFIG_DEFAULTS } = require('./room-config');
const { parseMessage } = require('./protocol');
const { RateLimiter, LIMITS } = require('./ratelimit');

const MAX_ROOMS = 50;
const MAX_ROOMS_PER_HOST = 3;

class Hub {
  constructor({ store, auth, now = Date.now, log = () => {}, roomDeps = {} }) {
    this.store = store;
    this.auth = auth;
    this.now = now;
    this.log = log;
    this.rooms = new Map();
    this.userConns = new Map();     // userId → Set(conn)
    this.limiter = new RateLimiter({ now });
    this.roomDeps = Object.assign({
      store, now, log,
      nicknameOf: (id) => store.nicknameOf(id),
      onClosed: (room) => this.onRoomClosed(room),
      onKick: (uid, room, conns) => { for (const c of conns) { c.roomId = null; c.send({ t: 'kicked', roomId: room.id }); } },
    }, roomDeps);
    if (auth) auth.onRevoke((uid) => this.revokeUser(uid));
  }

  /* 서버 시작 시 DB의 열린 방을 복구 */
  restore() {
    for (const data of this.store.loadActiveRooms()) {
      const room = new Room(data, this.roomDeps);
      if (room.status === 'waiting') { for (const s of room.seats) if (s.kind === 'human') room.markAway(s); }
      else room.restore();
      this.rooms.set(room.id, room);
      room.afterMemberLeft();   // 아무도 없으면 유휴 종료 타이머 시작
    }
    return this.rooms.size;
  }

  /* ───────── 연결 ───────── */
  connect(conn) {
    conn.roomId = null;
    let set = this.userConns.get(conn.user.id);
    if (!set) { set = new Set(); this.userConns.set(conn.user.id, set); }
    set.add(conn);
    conn.send({ t: 'hello', user: { id: conn.user.id, nickname: conn.user.nickname, role: conn.user.role }, rooms: this.roomsOfUser(conn.user.id) });
  }

  disconnect(conn) {
    const set = this.userConns.get(conn.user.id);
    if (set) { set.delete(conn); if (!set.size) this.userConns.delete(conn.user.id); }
    const room = conn.roomId && this.rooms.get(conn.roomId);
    if (room) room.disconnect(conn.user.id, conn);
    conn.roomId = null;
  }

  connCount(userId) { const s = this.userConns.get(userId); return s ? s.size : 0; }
  onlineCount() { return this.userConns.size; }

  /* 관리자 차단: 모든 방에서 직접 나간 것으로 처리 (캐시 → 다음 핸드부터 봇, 토너먼트 → 탈락) */
  removeUserFromRooms(uid) {
    for (const r of this.rooms.values()) {
      if (r.status === 'closed' || !(r.members.has(uid) || r.holdsSeat(uid))) continue;
      for (const c of r.leave(uid)) { c.roomId = null; c.send({ t: 'room.left', roomId: r.id }); }
    }
  }

  /* 세션 폐기(로그아웃·차단·비밀번호 변경) → 그 사용자의 연결을 모두 끊음 */
  revokeUser(userId) {
    const set = this.userConns.get(userId);
    if (!set) return;
    for (const c of [...set]) { c.send({ t: 'sessionRevoked' }); c.close(4001, 'session_revoked'); }
  }

  roomsOfUser(uid) {
    const out = [];
    for (const r of this.rooms.values()) if (r.status !== 'closed' && (r.holdsSeat(uid) || r.hostUserId === uid)) out.push(r.summary());
    return out;
  }

  onRoomClosed(room) {
    this.rooms.delete(room.id);
    for (const set of this.userConns.values()) for (const c of set) if (c.roomId === room.id) c.roomId = null;
  }

  /* ───────── 메시지 ───────── */
  handle(conn, raw) {
    if (!this.limiter.hit('msg:' + conn.id, ...LIMITS.wsMsgPerConn)) return conn.send({ t: 'error', code: 'rate_limited' });
    const { msg, error } = parseMessage(raw);
    if (error) return conn.send({ t: 'error', code: error });
    let err;
    try { err = this.dispatch(conn, msg); }
    catch (e) { this.log('메시지 처리 오류', msg.t, e.stack || e.message); err = 'server_error'; }
    if (err) conn.send({ t: 'error', code: err, ref: msg.t });
  }

  dispatch(conn, msg) {
    const uid = conn.user.id;
    switch (msg.t) {
      case 'ping': conn.send({ t: 'pong', serverTime: this.now() }); return null;
      case 'room.create': return this.createRoom(conn, msg);
      case 'room.join': {
        const room = this.rooms.get(msg.roomId);
        if (!room || room.status === 'closed') return 'room_not_found';
        if (conn.roomId && conn.roomId !== room.id) this.leaveConn(conn);
        const err = room.join(conn.user, conn);
        if (!err) conn.roomId = room.id;
        return err;
      }
    }
    const room = conn.roomId && this.rooms.get(conn.roomId);
    if (!room) return 'not_in_room';
    switch (msg.t) {
      case 'room.leave': {
        for (const c of room.leave(uid)) { c.roomId = null; c.send({ t: 'room.left', roomId: room.id }); }
        conn.roomId = null;
        return null;
      }
      case 'room.update': return room.update(uid, msg);
      case 'room.close': if (!room.isHost(uid)) return 'not_host'; room.close('host'); return null;
      case 'seat.take': {
        for (const r of this.rooms.values()) if (r !== room && r.status !== 'closed' && r.holdsSeat(uid)) return 'seated_elsewhere';
        return room.takeSeat(uid, msg.seat);
      }
      case 'seat.leave': return room.leaveSeat(uid);
      case 'game.start': return room.start(uid);
      case 'game.pause': return room.pause(uid);
      case 'game.resume': return room.resume(uid);
      case 'game.next': return room.next(uid);
      case 'act': return room.humanAct(uid, msg);
      case 'rebuy': return room.rebuy(uid);
      case 'sitOut': return room.sitOut(uid, true);
      case 'sitIn': return room.sitOut(uid, false);
      case 'kick': return room.kick(uid, msg.userId);
      case 'lock': return room.lock(uid, msg.locked);
    }
    return 'unknown_type';
  }

  leaveConn(conn) {
    const room = this.rooms.get(conn.roomId);
    if (room) room.disconnect(conn.user.id, conn);
    conn.roomId = null;
  }

  createRoom(conn, msg) {
    const uid = conn.user.id;
    const open = [...this.rooms.values()].filter((r) => r.status !== 'closed');
    if (open.length >= MAX_ROOMS) return 'too_many_rooms';
    if (open.filter((r) => r.hostUserId === uid).length >= MAX_ROOMS_PER_HOST) return 'host_room_limit';
    const n = normalizeName(msg.name);
    if (n.error) return n.error;
    const c = normalizeConfig(msg.config || {}, CONFIG_DEFAULTS);
    if (c.error) return c.error;
    const data = {
      id: newRoomId(), hostUserId: uid, name: n.name, status: 'waiting', locked: false, config: c.config,
      level: 0, buttonSeat: -1, handNo: 0, createdAt: this.now(), closedAt: null,
      seats: Array.from({ length: c.config.numSeats }, (_, i) => blankSeat(i)),
    };
    this.store.createRoom(data);
    const room = new Room(data, this.roomDeps);
    this.rooms.set(room.id, room);
    this.auth && this.auth.audit('room_create', { actor: uid, detail: { roomId: room.id } });
    if (conn.roomId) this.leaveConn(conn);
    conn.send({ t: 'room.created', roomId: room.id });
    const err = room.join(conn.user, conn);
    if (!err) conn.roomId = room.id;
    return err;
  }

  /* 관리자용 (4단계 관리자 API에서 사용) */
  listRooms() { return [...this.rooms.values()].filter((r) => r.status !== 'closed').map((r) => r.summary()); }
  closeRoom(id, reason = 'admin') { const r = this.rooms.get(id); if (!r) return 'room_not_found'; r.close(reason); return null; }

  /* 서버 종료: 방은 닫지 않는다 (재시작 후 체크포인트에서 복구) */
  shutdown() {
    for (const r of this.rooms.values()) { for (const t of r.timers) clearTimeout(t); r.timers.clear(); r.status === 'closed' || (r.gen++); }
    this.limiter.stop();
  }
}

module.exports = { Hub, MAX_ROOMS, MAX_ROOMS_PER_HOST };
