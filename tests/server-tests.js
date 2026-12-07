// node tests/server-tests.js — 멀티플레이 서버 테스트 (의존성: ws)
'use strict';
process.removeAllListeners('warning');   // node:sqlite 실험 기능 경고 숨김
const { openDb, userVersion } = require('../server/db');
const { Auth } = require('../server/auth');
const { Store } = require('../server/store');
const { Hub } = require('../server/hub');
const { parseMessage } = require('../server/protocol');
const { normalizeConfig, normalizeName } = require('../server/room-config');
const { H } = require('../server/engine');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) pass++; else { fail++; console.log('  ✗ ' + msg); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, step = 5) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(step); }
  return false;
}

const TIME_SCALE = 0.002;    // 30초 타이머 → 60ms, 2분 대기 → 240ms
function setup() {
  const db = openDb(':memory:');
  const auth = new Auth(db);
  const store = new Store(db);
  const hub = new Hub({ store, auth, roomDeps: { timeScale: TIME_SCALE, idleCloseMs: 60 * 60_000 } });
  // 시간을 500배 빠르게 돌리므로 연결당 초당 메시지 제한(20/s)에 걸린다 → 방 테스트에서만 끔 (제한 자체는 아래에서 따로 검사)
  const realHit = hub.limiter.hit.bind(hub.limiter);
  hub.limiter.hit = (key, ...rest) => (key.startsWith('msg:') ? true : realHit(key, ...rest));
  return { db, auth, store, hub };
}
async function makeUsers(auth, names) {
  const admin = (await auth.createAdmin({ loginId: 'admin01', password: 'admin-pass-123', nickname: '관리자' })).user;
  const users = [];
  for (const n of names) {
    const r = await auth.signup({ loginId: n, password: n + '-password', nickname: n.toUpperCase() }, '10.0.0.1');
    auth.approve(admin.id, r.user.id);
    users.push(auth.getUser(r.user.id));
  }
  return { admin, users };
}

/* 가짜 연결: 받은 메시지를 모으고, autoplay 면 내 차례에 엔진 봇 로직으로 대신 액션 */
let connSeq = 0;
function fakeConn(hub, u, { autoplay = false, onState } = {}) {
  const c = {
    id: ++connSeq, user: { id: u.id, nickname: u.nickname, role: u.role }, roomId: null, msgs: [], last: null, closed: false, autoplay,
    send(obj) {
      const copy = JSON.parse(JSON.stringify(obj));
      this.msgs.push(copy);
      if (copy.t === 'state') { this.last = copy.state; if (onState) onState(copy, this); if (this.autoplay) this.maybePlay(); }
    },
    close() { this.closed = true; },
    req(msg) { const before = this.msgs.length; hub.handle(this, JSON.stringify(msg)); const err = this.msgs.slice(before).find((m) => m.t === 'error'); return err ? err.code : null; },
    maybePlay() {
      const s = this.last;
      if (!s.turn || s.me.seatNo == null || s.turn.seat !== s.me.seatNo) return;
      const room = hub.rooms.get(s.room.id);
      const handNo = s.game.handNo, seq = s.game.actions.length;
      setImmediate(() => {
        const g = room.game;
        if (!g || g.handNo !== handNo || g.actions.length !== seq || g.toAct !== s.me.seatNo) return;
        const d = H.Strategy.decide(g, g.players[s.me.seatNo], { iters: 30 });
        const type = d.type === 'raise' ? 'raise' : d.type;
        this.req({ t: 'act', handNo, seq, type, amount: type === 'raise' ? Math.round(d.amount) : undefined });
      });
    },
  };
  hub.connect(c);
  return c;
}
const chipsOk = (g) => g.players.reduce((s, p) => s + p.stack, 0) === g.players.reduce((s, p) => s + p.invested, 0);

/* 깊은 검사: 보면 안 되는 필드가 있는지 */
function findForbidden(obj, viewerSeat, path = '') {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) { for (let i = 0; i < obj.length; i++) { const r = findForbidden(obj[i], viewerSeat, path + '[' + i + ']'); if (r) return r; } return null; }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'deck' || k === 'score' || k === 'history' || k === 'password_hash' || k === 'token') return path + '.' + k;
    if (k === 'cards' && Array.isArray(v) && v.length && !(obj.id === viewerSeat || obj.shown === true)) return path + '.cards(id=' + obj.id + ')';
    if (k === 'best5' && v && obj.shown !== true) return path + '.best5';
    const r = findForbidden(v, viewerSeat, path + '.' + k);
    if (r) return r;
  }
  return null;
}

async function main() {
  console.log('▶ DB 마이그레이션');
  {
    const db = openDb(':memory:');
    ok(userVersion(db) === 1, 'user_version = 1');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
    ok(['audit_log', 'hand_actions', 'hand_players', 'hands', 'room_seats', 'rooms', 'sessions', 'users'].every((t) => tables.includes(t)), '테이블 8개: ' + tables.join(','));
    ok(db.prepare('PRAGMA foreign_keys').get().foreign_keys === 1, '외래 키 켜짐');
    db.close();
  }

  console.log('▶ 인증');
  {
    const { auth } = setup();
    ok((await auth.signup({ loginId: 'ab', password: 'x'.repeat(12), nickname: '닉' + 1 })).error === 'invalid_login_id', '짧은 아이디 거부');
    ok((await auth.signup({ loginId: 'user01', password: 'short', nickname: '유저' })).error === 'password_too_short', '짧은 비밀번호 거부');
    ok((await auth.signup({ loginId: 'user01', password: 'user01', nickname: '유저' })).error, '비밀번호 = 아이디 거부');
    ok((await auth.signup({ loginId: 'user01', password: 'good-password', nickname: '<b>x' })).error === 'invalid_nickname', '닉네임 HTML 문자 거부');
    const s1 = await auth.signup({ loginId: 'User01', password: 'good-password', nickname: '유저1' }, '1.2.3.4');
    ok(s1.ok && s1.user.status === 'pending' && s1.user.loginId === 'user01', '가입 → 승인 대기, 아이디 소문자');
    ok((await auth.signup({ loginId: 'user01', password: 'good-password', nickname: '다른' })).error === 'taken', '중복 아이디 거부');
    ok((await auth.login({ loginId: 'user01', password: 'good-password' })).error === 'account_pending', '승인 전 로그인 거부');
    ok((await auth.login({ loginId: 'nobody', password: 'good-password' })).error === 'invalid_credentials', '없는 아이디 → 일반 오류');
    const adm = await auth.createAdmin({ loginId: 'boss', password: 'admin-password', nickname: '관리자' });
    ok(adm.ok && adm.user.role === 'admin' && adm.user.status === 'active', '관리자 생성');
    ok((await auth.createAdmin({ loginId: 'boss2', password: 'admin-password', nickname: '관리자2' })).error === 'admin_exists', '관리자는 1명');
    ok(auth.approve(s1.user.id, adm.user.id).error === 'forbidden', '일반 회원은 승인 불가');
    ok(auth.approve(adm.user.id, s1.user.id).ok, '관리자 승인');
    const l1 = await auth.login({ loginId: 'user01', password: 'good-password' }, '1.2.3.4', 'test');
    ok(l1.ok && l1.token && l1.csrf, '승인 후 로그인');
    ok(auth.validateSession(l1.token).user.id === s1.user.id, '세션 검증');
    ok(auth.validateSession('x'.repeat(43)) === null, '가짜 토큰 거부');
    const row = auth.db.prepare('SELECT token_hash FROM sessions LIMIT 1').get();
    ok(row.token_hash !== l1.token && row.token_hash.length === 64, 'DB에는 토큰 해시만');
    // 잠금
    for (let i = 0; i < 5; i++) await auth.login({ loginId: 'user01', password: 'wrong-password' });
    ok((await auth.login({ loginId: 'user01', password: 'good-password' })).error === 'locked', '5회 실패 → 맞는 비밀번호도 잠금');
    auth.db.prepare('UPDATE users SET locked_until = NULL WHERE id = ?').run(s1.user.id);
    // 비밀번호 변경 → 기존 세션 폐기
    let revoked = 0; auth.onRevoke(() => revoked++);
    const cp = await auth.changePassword(s1.user.id, 'good-password', 'new-password-1', 'test');
    ok(cp.ok && !auth.validateSession(l1.token) && auth.validateSession(cp.token), '비밀번호 변경 → 이전 세션 폐기, 새 세션');
    ok(revoked === 1, '폐기 알림');
    // 차단
    ok(auth.ban(adm.user.id, s1.user.id).ok && !auth.validateSession(cp.token), '차단 → 세션 폐기');
    ok((await auth.login({ loginId: 'user01', password: 'new-password-1' })).error === 'account_banned', '차단 계정 로그인 거부');
    ok(auth.ban(adm.user.id, adm.user.id).error === 'target_is_admin', '관리자는 차단 불가');
    ok(auth.unban(adm.user.id, s1.user.id).ok, '차단 해제');
    const tp = await auth.tempPassword(adm.user.id, s1.user.id);
    const lt = await auth.login({ loginId: 'user01', password: tp.tempPassword });
    ok(lt.ok && lt.user.mustChangePassword, '임시 비밀번호 → 변경 강제 표시');
    const logs = auth.db.prepare('SELECT event, detail_json FROM audit_log').all();
    ok(logs.some((l) => l.event === 'approve') && logs.some((l) => l.event === 'login_locked'), '감사 로그 기록');
    const secrets = ['good-password', 'wrong-password', 'new-password-1', tp.tempPassword, l1.token, cp.token];
    const dump = JSON.stringify(auth.db.prepare('SELECT * FROM audit_log').all());
    ok(!secrets.some((x) => dump.includes(x)), '감사 로그에 비밀번호·토큰 값 없음');
  }

  console.log('▶ 연결당 메시지 제한');
  {
    const db = openDb(':memory:');
    const auth = new Auth(db);
    const hub = new Hub({ store: new Store(db), auth });
    const { users: [u] } = await makeUsers(auth, ['rater']);
    const sent = [];
    const conn = { id: 999, ip: '1.1.1.1', user: { id: u.id, nickname: u.nickname, role: 'member' }, roomId: null, send: (m) => sent.push(m), close() {} };
    hub.connect(conn);
    for (let i = 0; i < 25; i++) hub.handle(conn, JSON.stringify({ t: 'ping' }));
    ok(sent.filter((m) => m.t === 'pong').length === 20 && sent.some((m) => m.code === 'rate_limited'), '초당 20개 초과 → rate_limited');
    hub.shutdown();
  }

  console.log('▶ 프로토콜 · 설정 검증');
  {
    ok(parseMessage('x'.repeat(5000)).error === 'too_large', '4KB 초과 거부');
    ok(parseMessage('{bad').error === 'bad_json', '잘못된 JSON');
    ok(parseMessage('{"t":"hack"}').error === 'unknown_type', '알 수 없는 종류');
    ok(parseMessage('{"t":"ping","x":1}').error === 'unknown_field', '알 수 없는 필드');
    ok(parseMessage('{"t":"act","handNo":1,"seq":0,"type":"raise","amount":-5}').error === 'bad_field', '음수 금액');
    ok(parseMessage('{"t":"room.join","roomId":"../../etc"}').error === 'bad_field', '방 ID 형식');
    ok(!!parseMessage('{"t":"act","handNo":3,"seq":7,"type":"call"}').msg, '정상 액션');
    ok(normalizeConfig({ numSeats: 11 }).error, '좌석 11 거부');
    ok(normalizeConfig({ sb: 100, bb: 100 }).error, 'BB <= SB 거부');
    ok(normalizeConfig({ actionTimer: 0 }).error, '멀티 무제한 타이머 거부');
    ok(normalizeConfig({ numSeats: 9, evil: 1 }).config.evil === undefined, '알 수 없는 키 버림');
    ok(normalizeName('<script>').error && normalizeName('친구들 방').name === '친구들 방', '방 이름 검증');
  }

  console.log('▶ 방: 9석 = 사람 2 + 봇 7, 정보 차단');
  {
    const { auth, hub, db } = setup();
    const { users: [a, b] } = await makeUsers(auth, ['alice', 'bobby']);
    let leak = null, sawShown = false, handsSeen = new Set(), chipErr = 0;
    const onState = (m, c) => {
      const seat = m.state.me.seatNo;
      const bad = findForbidden(m.state, seat) || findForbidden(m.events, -2);
      if (bad && !leak) leak = `${c.user.nickname}: ${bad}`;
      if (m.state.game && m.state.game.players.some((p) => p.shown && p.id !== seat && p.cards.length)) sawShown = true;
    };
    const ca = fakeConn(hub, a, { autoplay: true, onState });
    const cb = fakeConn(hub, b, { autoplay: true, onState });
    ok(ca.req({ t: 'room.create', name: '테스트', config: { numSeats: 9, botDelay: 200, nextDelay: 1000 } }) === null, '방 생성');
    const roomId = ca.roomId;
    ok(/^[A-Za-z0-9_-]{22}$/.test(roomId), '방 ID 22자 난수');
    ok(cb.req({ t: 'room.join', roomId }) === null, '링크로 입장');
    ok(ca.req({ t: 'seat.take', seat: 0 }) === null && cb.req({ t: 'seat.take', seat: 4 }) === null, '좌석 선택');
    ok(cb.req({ t: 'seat.take', seat: 5 }) === 'already_seated', '한 사람 한 좌석');
    ok(cb.req({ t: 'game.start' }) === 'not_host', '방장만 시작');
    ok(ca.req({ t: 'game.start' }) === null, '게임 시작');
    const room = hub.rooms.get(roomId);
    ok(room.seats.filter((s) => s.kind === 'bot').length === 7 && room.seats.filter((s) => s.kind === 'human').length === 2, '빈 7석은 봇으로');
    room.game.on((ev) => { if (ev.type === 'handEnd') { handsSeen.add(room.game.handNo); if (!chipsOk(room.game)) chipErr++; } });
    await waitFor(() => handsSeen.size >= 120, 60000);
    ok(handsSeen.size >= 120, `120핸드 진행 (${handsSeen.size})`);
    ok(leak === null, '다른 사람 카드·덱 노출 없음 ' + (leak || ''));
    ok(sawShown, '쇼다운 공개 카드는 전달됨');
    ok(chipErr === 0, '칩 보존');
    const hands = db.prepare('SELECT COUNT(*) AS n FROM hands WHERE room_id = ?').get(roomId).n;
    ok(hands >= handsSeen.size - 1, `핸드 DB 저장 (${hands})`);
    const hp = db.prepare('SELECT * FROM hand_players WHERE user_id = ? LIMIT 1').get(a.id);
    ok(hp && /^[2-9TJQKA][shdc] [2-9TJQKA][shdc]$/.test(hp.hole_cards), '내 홀카드 기록');
    ok(cb.req({ t: 'act', handNo: 1, seq: 0, type: 'fold' }) !== null, '지난 핸드 액션 거부');
    room.close('test');
  }

  console.log('▶ 방: 시간 초과 · 캐시 봇 대체 · 복귀 · 중간 합류');
  {
    const { auth, hub, db } = setup();
    const { users: [a, b, c] } = await makeUsers(auth, ['alice', 'bobby', 'carol']);
    const ca = fakeConn(hub, a, { autoplay: true });
    const cb = fakeConn(hub, b);                       // 아무것도 안 함 → 시간 초과
    ca.req({ t: 'room.create', name: '캐시', config: { numSeats: 6, botDelay: 200, nextDelay: 1000, actionTimer: 10, replaceAfterSec: 30 } });
    const room = hub.rooms.get(ca.roomId);
    cb.req({ t: 'room.join', roomId: room.id });
    ca.req({ t: 'seat.take', seat: 0 }); cb.req({ t: 'seat.take', seat: 1 });
    ca.req({ t: 'game.start' });
    await waitFor(() => db.prepare('SELECT COUNT(*) AS n FROM hand_actions WHERE auto = 1').get().n > 0, 5000);
    ok(db.prepare('SELECT COUNT(*) AS n FROM hand_actions WHERE auto = 1 AND seat_no = 1').get().n > 0, '시간 초과 → 자동 액션 기록');
    // B 연결 끊김 → 대체 대기(60ms) → 다음 핸드에 봇으로
    const stackBefore = () => room.game.players[1].stack;
    hub.disconnect(cb);
    ok(room.seats[1].awaySince != null, '끊김 → 자리 비움');
    await waitFor(() => room.seats[1].kind === 'bot', 5000);
    ok(room.seats[1].kind === 'bot' && room.seats[1].userId === b.id && !room.game.players[1].isHuman, '대기 시간 뒤 봇으로 대체 (주인 기록 유지)');
    const parked = room.seats[1].humanStack;
    ok(parked != null, `나갈 때 칩 보관 (${parked})`);
    // 복귀
    const cb2 = fakeConn(hub, b);
    cb2.req({ t: 'room.join', roomId: room.id });
    ok(room.seats[1].pending === 'return', '재접속 → 복귀 대기');
    await waitFor(() => room.seats[1].kind === 'human', 5000);
    ok(room.game.players[1].isHuman && (room.game.players[1].stack === parked || room.game.handNo > 0), '다음 핸드부터 사람으로 복귀');
    // 중간 합류: C가 봇 좌석 넘겨받기
    const cc = fakeConn(hub, c, { autoplay: true });
    cc.req({ t: 'room.join', roomId: room.id });
    ok(cc.req({ t: 'seat.take', seat: 1 }) === 'seat_taken', '사람 좌석은 넘겨받기 불가');
    ok(cc.req({ t: 'seat.take', seat: 3 }) === null && room.seats[3].pending === 'takeover', '봇 좌석 넘겨받기 요청');
    await waitFor(() => room.seats[3].kind === 'human', 5000);
    ok(room.seats[3].userId === c.id && room.game.players[3].isHuman, '다음 핸드부터 합류');
    ok(cb2.req({ t: 'kick', userId: c.id }) === 'not_host', '강퇴는 방장만');
    ok(ca.req({ t: 'kick', userId: c.id }) === null && cc.roomId === null, '방장 강퇴');
    ok(cc.req({ t: 'room.join', roomId: room.id }) === 'kicked', '강퇴 후 재입장 불가');
    room.close('test');
  }

  console.log('▶ 방: 토너먼트 나가기 → 탈락, 연결 끊김 → 대기 후 탈락');
  {
    const { auth, hub } = setup();
    const { users: [a, b, c] } = await makeUsers(auth, ['alice', 'bobby', 'carol']);
    const ca = fakeConn(hub, a, { autoplay: true });
    const cb = fakeConn(hub, b, { autoplay: true });
    const cc = fakeConn(hub, c, { autoplay: true });
    ca.req({ t: 'room.create', name: '토너', config: { mode: 'tournament', numSeats: 5, botDelay: 200, nextDelay: 1000, eliminateAfterSec: 30 } });
    const room = hub.rooms.get(ca.roomId);
    cb.req({ t: 'room.join', roomId: room.id }); cc.req({ t: 'room.join', roomId: room.id });
    ca.req({ t: 'seat.take', seat: 0 }); cb.req({ t: 'seat.take', seat: 2 }); cc.req({ t: 'seat.take', seat: 3 });
    ca.req({ t: 'game.start' });
    await waitFor(() => room.game.handNo >= 2, 5000);
    const dd = fakeConn(hub, (await makeUsersExtra(auth, 'dave')));
    dd.req({ t: 'room.join', roomId: room.id });
    ok(dd.req({ t: 'seat.take', seat: 1 }) === 'tournament_started', '토너먼트 시작 후 합류 불가');
    const leaveRes = cb.req({ t: 'room.leave' }); ok(leaveRes === null, 'B 직접 나가기: ' + leaveRes);
    await waitFor(() => room.game.players[2].out, 5000);
    ok(room.game.players[2].out && room.game.players[2].place > 0 && room.game.players[2].stack === 0, `B 탈락 (${room.game.players[2].place}위), 칩 몰수`);
    hub.disconnect(cc);
    await waitFor(() => room.game.players[3].out, 5000);
    ok(room.game.players[3].out, 'C 끊김 → 대기 후 탈락');
    room.close('test');
  }

  console.log('▶ 서버 재시작 복구');
  {
    const { auth, hub, db, store } = setup();
    const { users: [a] } = await makeUsers(auth, ['alice']);
    const ca = fakeConn(hub, a, { autoplay: true });
    ca.req({ t: 'room.create', name: '복구', config: { numSeats: 4, botDelay: 200, nextDelay: 1000 } });
    const room = hub.rooms.get(ca.roomId);
    ca.req({ t: 'seat.take', seat: 2 });
    ca.req({ t: 'game.start' });
    await waitFor(() => room.handNo >= 5, 5000);
    hub.shutdown();          // 진행 중 핸드는 버려짐
    const saved = { handNo: room.handNo, stacks: room.seats.map((s) => s.stack) };
    const hub2 = new Hub({ store, auth, roomDeps: { timeScale: TIME_SCALE } });
    ok(hub2.restore() === 1, '열린 방 1개 복구');
    const r2 = hub2.rooms.get(room.id);
    ok(r2.status === 'paused' && r2.pauseReason === 'restored', '복구 → 일시정지');
    ok(r2.game.handNo === saved.handNo && r2.game.players.every((p, i) => p.stack === saved.stacks[i]), '마지막으로 끝난 핸드의 칩 그대로');
    const ca2 = fakeConn(hub2, a, { autoplay: true });
    ca2.req({ t: 'room.join', roomId: room.id });
    await waitFor(() => r2.game.handNo > saved.handNo + 1, 5000);
    ok(r2.status === 'playing' && r2.game.handNo > saved.handNo, '좌석 주인이 돌아오면 이어서 진행');
    ok(db.prepare('SELECT COUNT(*) AS n FROM hands WHERE room_id = ?').get(room.id).n === r2.game.handNo - (r2.game.handOver ? 0 : 1), '핸드 번호 연속 저장');
    r2.close('test');
  }

  await httpTests();
  await clientTests();
}

let extraSeq = 0;
async function makeUsersExtra(auth, name) {
  const admin = auth.db.prepare("SELECT id FROM users WHERE role = 'admin'").get();
  const r = await auth.signup({ loginId: name + (++extraSeq), password: name + '-password', nickname: name + extraSeq });
  auth.approve(admin.id, r.user.id);
  return auth.getUser(r.user.id);
}

async function httpTests() {
  console.log('▶ HTTP · WebSocket');
  const { createServer } = require('../server/index');
  const WebSocket = require('ws');
  const ORIGIN = 'http://test.local';
  const app = createServer({ dev: false, port: 0, host: '127.0.0.1', dbFile: ':memory:', allowedOrigins: [ORIGIN], cookieSecure: false, trustProxy: false, serveStatic: false }, { log: () => {} });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Origin: ORIGIN }, headers), body: JSON.stringify(body) });
  try {
    let r = await post('/api/auth/signup', { loginId: 'httpuser', password: 'http-password', nickname: '웹유저' });
    ok(r.status === 201, '가입 201');
    r = await post('/api/auth/signup', { loginId: 'httpuser2', password: 'http-password', nickname: '웹유저2' }, { Origin: 'http://evil.example' });
    ok(r.status === 403, '다른 Origin 가입 거부');
    r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: ORIGIN }, body: '{}' });
    ok(r.status === 415, 'JSON 아닌 본문 거부');
    r = await post('/api/auth/login', { loginId: 'httpuser', password: 'http-password' });
    ok(r.status === 403 && (await r.json()).error === 'account_pending', '승인 전 로그인 403');
    const adm = await app.auth.createAdmin({ loginId: 'boss', password: 'boss-password', nickname: '관리자' });
    const u = app.auth.db.prepare("SELECT id FROM users WHERE login_id = 'httpuser'").get();
    app.auth.approve(adm.user.id, u.id);
    r = await post('/api/auth/login', { loginId: 'httpuser', password: 'http-password' });
    const setCookie = r.headers.get('set-cookie') || '';
    const body = await r.json();
    ok(r.status === 200 && /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie), '로그인 → HttpOnly·SameSite 쿠키');
    const cookie = setCookie.split(';')[0];
    r = await fetch(base + '/auth/check', { headers: { Cookie: cookie } });
    ok(r.status === 204, 'forward_auth 통과');
    r = await fetch(base + '/auth/check');
    ok(r.status === 401, '쿠키 없음 401');
    r = await fetch(base + '/auth/check?role=admin', { headers: { Cookie: cookie } });
    ok(r.status === 403, '관리자 경로 회원 403');
    r = await fetch(base + '/api/auth/me', { headers: { Cookie: cookie } });
    const me = await r.json();
    ok(me.user.nickname === '웹유저' && me.csrf === body.csrf && !('password_hash' in me.user), '/me 응답에 해시 없음');
    r = await post('/api/auth/logout', {}, { Cookie: cookie });
    ok(r.status === 403, 'CSRF 토큰 없는 로그아웃 거부');

    const wsOpen = (headers) => new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
      const msgs = [];
      ws.on('message', (d) => msgs.push(JSON.parse(d)));
      ws.on('open', () => resolve({ ws, msgs, ok: true }));
      ws.on('unexpected-response', (req, res) => resolve({ ok: false, status: res.statusCode }));
      ws.on('error', () => resolve({ ok: false }));
    });
    let w = await wsOpen({ Origin: ORIGIN });
    ok(!w.ok && w.status === 401, '쿠키 없는 WebSocket 거부');
    w = await wsOpen({ Origin: 'http://evil.example', Cookie: cookie });
    ok(!w.ok && w.status === 403, '다른 Origin WebSocket 거부');
    w = await wsOpen({ Origin: ORIGIN, Cookie: cookie });
    ok(w.ok, 'WebSocket 연결');
    await waitFor(() => w.msgs.some((m) => m.t === 'hello'), 2000);
    ok(w.msgs.some((m) => m.t === 'hello' && m.user.nickname === '웹유저'), 'hello 수신');
    w.ws.send(JSON.stringify({ t: 'room.create', name: '웹방', config: { numSeats: 6 } }));
    await waitFor(() => w.msgs.some((m) => m.t === 'state'), 2000);
    ok(w.msgs.some((m) => m.t === 'room.created') && w.msgs.some((m) => m.t === 'state'), '방 생성 → 상태 수신');
    w.ws.send('x'.repeat(5000));
    await waitFor(() => w.ws.readyState === WebSocket.CLOSED, 2000);
    ok(w.ws.readyState === WebSocket.CLOSED, '4KB 초과 메시지 → 연결 종료');
    // 로그아웃 → 열린 연결 끊김
    w = await wsOpen({ Origin: ORIGIN, Cookie: cookie });
    const closed = new Promise((res) => w.ws.on('close', (code) => res(code)));
    r = await post('/api/auth/logout', {}, { Cookie: cookie, 'X-CSRF-Token': body.csrf });
    ok(r.status === 200, '로그아웃');
    ok((await Promise.race([closed, sleep(2000).then(() => 'timeout')])) === 4001, '로그아웃 → WebSocket 종료(4001)');
    r = await fetch(base + '/auth/check', { headers: { Cookie: cookie } });
    ok(r.status === 401, '로그아웃 후 쿠키 무효');
  } finally {
    await app.close();
  }
}

/* 브라우저 클라이언트(js/source-remote.js)를 실제 서버에 연결해 사람 2명 + 봇 2명으로 플레이 */
async function clientTests() {
  console.log('▶ 클라이언트 RemoteSource ↔ 서버');
  const { createServer } = require('../server/index');
  const WebSocket = require('ws');
  require('../js/net.js');
  require('../js/source-remote.js');
  const ORIGIN = 'http://test.local';
  const app = createServer({ dev: false, port: 0, host: '127.0.0.1', dbFile: ':memory:', allowedOrigins: [ORIGIN], cookieSecure: false, trustProxy: false, serveStatic: false },
    { log: () => {}, roomDeps: { timeScale: 0.01, runoutDelay: 5, autoActDelay: 5 } });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Origin: ORIGIN }, headers), body: JSON.stringify(body) });
  const srcs = [];
  try {
    const adm = await app.auth.createAdmin({ loginId: 'boss', password: 'boss-password', nickname: '관리자' });
    const login = async (id, nick) => {
      await post('/api/auth/signup', { loginId: id, password: 'client-password', nickname: nick });
      app.auth.approve(adm.user.id, app.auth.db.prepare('SELECT id FROM users WHERE login_id = ?').get(id).id);
      const r = await post('/api/auth/login', { loginId: id, password: 'client-password' });
      return (r.headers.get('set-cookie') || '').split(';')[0];
    };
    const open = (cookie, { autoplay = true } = {}) => new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: ORIGIN, Cookie: cookie } });
      const src = new globalThis.Holdem.RemoteSource({ transport: { send: (o) => { if (ws.readyState !== 1) return false; ws.send(JSON.stringify(o)); return true; }, close: () => ws.close() } });
      src.log = { turns: 0, actEvents: 0, newHands: 0, handOvers: 0, doubleBlocked: 0, errors: [], leaks: 0 };
      src.on((ev) => {
        if (ev.type === 'newHand') src.log.newHands++;
        if (ev.type === 'handOver') src.log.handOvers++;
        if (ev.type === 'action') src.log.actEvents++;
        if (ev.type === 'serverError') src.log.errors.push(ev.code);
        if (ev.type === 'render') {
          const me = src.me();
          for (const p of src.game.players) if (p.cards.length && (!me || p.id !== me.id) && !p.shown) src.log.leaks++;
        }
        if (ev.type === 'turn' && autoplay) {
          src.log.turns++;
          const L = src.game.legal(src.me());
          const type = L.toCall > 0 ? 'call' : 'check';
          if (src.act(type, 0, { cm: true }) !== true) src.log.errors.push('act_send_failed');
          if (src.act(type, 0, { cm: true }) === false) src.log.doubleBlocked++;
        }
      });
      ws.on('message', (d) => src.receive(JSON.parse(d)));
      ws.on('open', () => resolve(src));
      srcs.push(src);
    });
    const A = await open(await login('alice01', '앨리스'));
    const B = await open(await login('bobby01', '바비'));
    const C = await open(await login('carol01', '캐롤'), { autoplay: false });
    await waitFor(() => A.user && B.user && C.user, 2000);
    A.send({ t: 'room.create', name: '클라방', config: { numSeats: 4, mode: 'cash', autoNext: true, nextDelay: 1000, botDelay: 200 } });
    await waitFor(() => A.roomId, 2000);
    const id = A.roomId;
    B.roomId = id; C.roomId = id;
    B.send({ t: 'room.join', roomId: id }); C.send({ t: 'room.join', roomId: id });
    A.send({ t: 'seat.take', seat: 0 }); B.send({ t: 'seat.take', seat: 2 });
    await waitFor(() => A.state && A.state.seats[2].kind === 'human', 2000);
    ok(A.isHost() && !B.isHost(), '방장 판별');
    A.send({ t: 'game.start' });
    await waitFor(() => A.game.handNo >= 6 && B.game.handNo >= 6 && C.game.handNo >= 6, 15000);
    ok(A.game.handNo >= 6, '6핸드 이상 진행: ' + A.game.handNo);
    ok(A.me() && A.me().id === 0 && B.me() && B.me().id === 2, 'me() = 내 좌석 (사람 여러 명)');
    ok(C.me() === null && !C.isMyTurn(), '관전자는 me() 없음');
    ok(A.log.turns > 0 && B.log.turns > 0, '두 사람 모두 차례 받음: ' + A.log.turns + '/' + B.log.turns);
    ok(A.log.doubleBlocked === A.log.turns && B.log.doubleBlocked === B.log.turns, '같은 차례 중복 전송 차단');
    ok(A.log.leaks === 0 && B.log.leaks === 0 && C.log.leaks === 0, '화면에 남의 카드 없음 (공개 제외)');
    ok(A.log.newHands >= 5 && A.log.handOvers >= 5 && A.history.length >= 5, '핸드 기록·handOver: ' + A.history.length);
    ok(A.log.actEvents > 0 && C.log.actEvents > 0, '액션 이벤트 수신');
    ok(typeof A.game.pot() === 'number' && Array.isArray(A.game.livePlayers ? A.game.livePlayers() : []), '엔진 메서드 사용 가능');
    ok(!A.log.errors.includes('stale') && !B.log.errors.includes('not_your_turn'), '오류 없음: ' + [...A.log.errors, ...B.log.errors].join(','));
    // 누적 통계 API
    const cookieA = await (async () => { const r = await post('/api/auth/login', { loginId: 'alice01', password: 'client-password' }); return (r.headers.get('set-cookie') || '').split(';')[0]; })();
    const st = await (await fetch(base + '/api/me/stats', { headers: { Cookie: cookieA } })).json();
    ok(st.hands >= 4 && st.chartTotal > 0 && st.chartMatch === st.chartTotal, '누적 통계: ' + JSON.stringify(st));
    ok((await fetch(base + '/api/me/stats')).status === 401, '통계 API 로그인 필요');
    // 방 나가기 → roomLeft
    let left = false;
    C.on((ev) => { if (ev.type === 'roomLeft') left = true; });
    C.send({ t: 'room.leave' });
    await waitFor(() => left, 2000);
    ok(left && C.roomId === null, '방 나가기 → roomLeft');
  } finally {
    for (const s of srcs) s.stop();
    await app.close();
  }
}

main().then(() => {
  console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
  process.exit(fail ? 1 : 0);
}, (e) => { console.error(e); process.exit(1); });
