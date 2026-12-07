'use strict';
/* 방 = 엔진 Game 하나 + 좌석 + 봇 + 액션 타이머 + 나간 사람 처리 + 체크포인트 (기획서 §3)
 *
 * 좌석 번호 = 엔진 player.id. 게임을 시작하면 좌석 수만큼 플레이어를 만들고, 사람이 없는 좌석은 봇으로 채운다.
 * 좌석 변경(봇 대체·복귀·넘겨받기·탈락·자리 비움)은 핸드와 핸드 사이(applyBoundary)에만 적용한다.
 *
 * 나간 사람 (R8)
 *   캐시:    끊김 → replaceAfterSec 뒤 봇으로 대체 / 직접 나가기 → 다음 핸드부터 봇. 돌아오면 나갈 때 칩으로 복귀
 *   토너먼트: 끊김 → eliminateAfterSec 뒤 탈락 / 직접 나가기 → 탈락. 남은 칩은 몰수
 *   자리 비움·나가는 중인 사람의 차례는 타이머를 기다리지 않고 바로 자동 체크/폴드
 */
const { H, cardsText } = require('./engine');
const { gameView, eventView } = require('./view');
const { BOT_NAMES, PROFILE_IDS, MAX_STACK, normalizeConfig, normalizeName, blankSeat } = require('./room-config');

class Room {
  /* data: DB 형태의 방 (store.loadActiveRooms 와 같은 모양)
   * deps: { store, now, nicknameOf(userId), log, timeScale, onClosed(room, memberIds), onKick(userId, room, conns),
   *         runoutDelay, autoActDelay, idleCloseMs } */
  constructor(data, deps) {
    this.id = data.id;
    this.hostUserId = data.hostUserId;
    this.name = data.name;
    this.status = data.status;
    this.locked = !!data.locked;
    this.config = data.config;
    this.level = data.level | 0;
    this.buttonSeat = data.buttonSeat ?? -1;
    this.handNo = data.handNo | 0;
    this.createdAt = data.createdAt;
    this.closedAt = data.closedAt ?? null;
    const stacks = this.config.seatStacks || [];
    this.seats = data.seats.map((s) => Object.assign(blankSeat(s.seatNo), s, {
      startStack: stacks[s.seatNo] ?? null, pending: null, takeoverUserId: null, leftExplicit: false, sitOutReq: null,
    }));
    this.deps = Object.assign({ now: Date.now, log: () => {}, timeScale: 1, runoutDelay: 1000, autoActDelay: 700, idleCloseMs: 30 * 60_000, onClosed() {}, onKick() {} }, deps);
    this.now = this.deps.now;
    this.members = new Map();      // userId → { nickname, conns: Set }
    this.nicks = new Map();        // userId → nickname 캐시
    this.banned = new Set();       // 강퇴된 사용자 (재입장 불가)
    this.game = null;
    this.gen = 0;                  // 예약 작업 세대 — 바뀌면 이전 예약 무시
    this.turn = null;              // { seat, deadline, total, id }
    this.turnSeq = 0;
    this.timers = new Set();
    this.awayTimers = new Map();   // seatNo → timeout
    this.idleTimer = null;
    this.pauseReason = null;       // 'host' | 'empty' | 'restored'
    this.pauseRequested = null;    // 핸드 도중 요청된 일시정지 (핸드 끝나면 적용)
    this.eventBuf = [];
    this.handMeta = null;
  }

  /* ───────── 유틸 ───────── */
  ms(x) { return Math.max(0, Math.round(x * this.deps.timeScale)); }
  later(fn, ms, { bound = true } = {}) {
    const gen = this.gen;
    const t = setTimeout(() => { this.timers.delete(t); if (this.status === 'closed') return; if (bound && gen !== this.gen) return; fn(); }, ms);
    this.timers.add(t);
    return t;
  }
  cancel(t) { if (t) { clearTimeout(t); this.timers.delete(t); } }
  nick(userId) {
    if (userId == null) return null;
    const m = this.members.get(userId);
    if (m) return m.nickname;
    if (!this.nicks.has(userId)) this.nicks.set(userId, this.deps.nicknameOf(userId));
    return this.nicks.get(userId);
  }
  botName(seat) { return BOT_NAMES[seat.seatNo % BOT_NAMES.length]; }
  seatStart(seat) { return seat.startStack ?? this.config.startStack; }
  isHost(uid) { return uid === this.hostUserId; }
  inGame() { return !!this.game && (this.status === 'playing' || this.status === 'paused'); }
  /* 이 사용자가 소유한 좌석 (사람 좌석, 또는 봇으로 대체된 원래 주인) */
  seatOf(uid) { return this.seats.find((s) => s.userId === uid && s.kind !== 'open') || null; }
  /* 좌석을 차지하고 있거나 넘겨받기 대기 중인지 (한 사람 한 좌석) */
  holdsSeat(uid) { return !!this.seatOf(uid) || this.seats.some((s) => s.takeoverUserId === uid); }
  connected(uid) { return this.members.has(uid); }
  isAway(seat) { return seat.kind === 'human' && (!!seat.awaySince || !this.connected(seat.userId) || seat.pending === 'replace' || seat.pending === 'eliminate'); }
  emitSeat(seat, change) { this.pushEvent({ type: 'seat', seat: seat.seatNo, change, nickname: this.nick(seat.userId ?? seat.takeoverUserId) }); }
  pushEvent(ev) {
    const v = eventView(ev);
    if (!v) return;
    this.eventBuf.push(v);
    if (this.eventBuf.length > 300) this.eventBuf.shift();
  }
  save() { try { this.deps.store.saveRoomAndSeats(this); } catch (e) { this.deps.log('방 저장 실패', this.id, e.message); } }

  /* ───────── 입장 / 퇴장 ───────── */
  join(user, conn) {
    if (this.status === 'closed') return 'room_closed';
    if (this.banned.has(user.id)) return 'kicked';
    const seat = this.seatOf(user.id);
    if (this.locked && !seat && !this.members.has(user.id) && !this.isHost(user.id)) return 'room_locked';
    let m = this.members.get(user.id);
    if (!m) { m = { nickname: user.nickname, conns: new Set() }; this.members.set(user.id, m); }
    this.nicks.set(user.id, user.nickname);
    m.conns.add(conn);
    if (this.idleTimer) { this.cancel(this.idleTimer); this.idleTimer = null; }
    if (seat) this.onUserBack(seat);
    this.broadcast();
    return null;
  }

  onUserBack(seat) {
    if (seat.awaySince) seat.awaySince = null;
    this.cancel(this.awayTimers.get(seat.seatNo));
    this.awayTimers.delete(seat.seatNo);
    if (this.inGame()) {
      if (this.config.mode === 'cash') {
        if (seat.kind === 'bot' && seat.userId) { seat.pending = 'return'; this.emitSeat(seat, 'returning'); }
        else if (seat.pending === 'replace' && !seat.leftExplicit) seat.pending = null;
      } else if (seat.pending === 'eliminate' && !seat.leftExplicit) seat.pending = null;
    }
    if (this.status === 'paused' && (this.pauseReason === 'empty' || this.pauseReason === 'restored')) this.resumeInternal();
  }

  /* 연결 하나가 끊김. 그 사용자의 연결이 모두 끊기면 자리 비움 처리 */
  disconnect(uid, conn) {
    const m = this.members.get(uid);
    if (!m) return;
    m.conns.delete(conn);
    if (m.conns.size) return;
    this.members.delete(uid);
    this.onUserGone(uid, false);
    this.afterMemberLeft();
  }

  /* 직접 나가기 (방에서 퇴장). 그 사용자의 연결 목록을 돌려줌 */
  leave(uid) {
    const m = this.members.get(uid);
    this.members.delete(uid);
    this.onUserGone(uid, true);
    this.afterMemberLeft();
    return m ? [...m.conns] : [];
  }

  afterMemberLeft() {
    if (!this.members.size && !this.idleTimer && this.status !== 'closed') {
      this.idleTimer = this.later(() => this.close('idle'), this.ms(this.deps.idleCloseMs), { bound: false });
    }
    this.broadcast();
  }

  onUserGone(uid, explicit) {
    for (const s of this.seats) if (s.takeoverUserId === uid) { s.takeoverUserId = null; if (s.pending === 'takeover') s.pending = null; }
    const seat = this.seatOf(uid);
    if (!seat) return;
    if (!this.inGame()) {
      if (explicit) this.freeSeat(seat);
      else this.markAway(seat);
      return;
    }
    if (this.config.mode === 'cash') {
      if (seat.kind === 'bot') {            // 이미 봇으로 대체된 좌석의 주인
        if (seat.pending === 'return') seat.pending = null;
        if (explicit) { seat.userId = null; seat.humanStack = null; }   // 복귀 권리 포기
        this.save();
        return;
      }
      if (explicit) { seat.leftExplicit = true; seat.pending = 'replace'; seat.awaySince = this.now(); this.emitSeat(seat, 'leaving'); }
      else this.markAway(seat);
    } else {
      const p = this.game.players[seat.seatNo];
      if (p.out) return;                    // 이미 탈락 → 관전자
      if (explicit) { seat.leftExplicit = true; seat.pending = 'eliminate'; seat.awaySince = this.now(); this.emitSeat(seat, 'leaving'); }
      else this.markAway(seat);
    }
    this.autoActIfAway();
  }

  /* 자리 비움 + 대기 시간 타이머. 타이머가 끝날 때의 방 상태에 따라 처리 */
  markAway(seat) {
    seat.awaySince = this.now();
    this.emitSeat(seat, 'away');
    this.cancel(this.awayTimers.get(seat.seatNo));
    const sec = this.config.mode === 'tournament' && this.game ? this.config.eliminateAfterSec : this.config.replaceAfterSec;
    const t = this.later(() => {
      this.awayTimers.delete(seat.seatNo);
      if (!seat.awaySince || seat.kind !== 'human' || this.connected(seat.userId)) return;
      if (!this.inGame()) this.freeSeat(seat);
      else if (this.config.mode === 'cash') seat.pending = 'replace';
      else if (!this.game.players[seat.seatNo].out) seat.pending = 'eliminate';
      this.save();
      this.broadcast();
    }, this.ms(sec * 1000), { bound: false });
    this.awayTimers.set(seat.seatNo, t);
    this.autoActIfAway();
  }

  freeSeat(seat) {
    this.emitSeat(seat, 'left');
    Object.assign(seat, blankSeat(seat.seatNo), { startStack: seat.startStack, botProfile: seat.botProfile });
    this.cancel(this.awayTimers.get(seat.seatNo));
    this.awayTimers.delete(seat.seatNo);
    this.save();
  }

  /* 지금 차례인 사람이 자리를 비웠으면 타이머를 기다리지 않고 자동 처리 */
  autoActIfAway() {
    const g = this.game;
    if (!g || !this.inGame() || g.handOver || g.runoutPending || g.toAct == null) return;
    const seat = this.seats[g.toAct];
    if (!g.players[g.toAct].isHuman || !this.isAway(seat)) return;
    if (this.turn && this.turn.seat === seat.seatNo) {
      this.turn = null;
      this.gen++;
      this.later(() => this.autoAct(seat.seatNo), this.ms(this.deps.autoActDelay));
    }
  }

  /* ───────── 좌석 ───────── */
  takeSeat(uid, seatNo) {
    if (this.holdsSeat(uid)) return 'already_seated';
    const seat = this.seats[seatNo];
    if (!seat) return 'bad_seat';
    if (this.status === 'waiting') {
      if (seat.kind !== 'open') return 'seat_taken';
      seat.kind = 'human';
      seat.userId = uid;
      this.emitSeat(seat, 'sat');
    } else if (this.inGame()) {
      if (this.config.mode === 'tournament') return 'tournament_started';
      if (seat.kind !== 'bot' || seat.userId || seat.pending) return 'seat_taken';
      seat.pending = 'takeover';
      seat.takeoverUserId = uid;
      this.emitSeat(seat, 'takeover');
    } else return 'bad_state';
    this.save();
    this.broadcast();
    return null;
  }

  leaveSeat(uid) {
    if (!this.holdsSeat(uid)) return 'not_seated';
    this.onUserGone(uid, true);
    this.save();
    this.broadcast();
    return null;
  }

  /* 방 설정·좌석 구성 변경 (방장, 대기 중에만)
   * seats: [{ kind: 'open'|'bot', botProfile, stack(null=기본) }] — 사람이 앉은 좌석의 kind 는 바뀌지 않음 */
  update(uid, { name, config, seats }) {
    if (!this.isHost(uid)) return 'not_host';
    if (this.status !== 'waiting') return 'bad_state';
    let nextName = this.name, nextCfg = this.config;
    if (name !== undefined) { const r = normalizeName(name); if (r.error) return r.error; nextName = r.name; }
    if (config !== undefined) { const r = normalizeConfig(config, this.config); if (r.error) return r.error; nextCfg = r.config; }
    const n = nextCfg.numSeats;
    if (n < this.seats.length && this.seats.slice(n).some((s) => s.kind === 'human')) return 'seat_occupied';
    if (seats !== undefined) {
      if (seats.length !== n) return 'bad_seats';
      for (const s of seats) {
        if (s.kind !== undefined && s.kind !== 'open' && s.kind !== 'bot') return 'bad_seats';
        if (s.botProfile !== undefined && !PROFILE_IDS.includes(s.botProfile)) return 'bad_seats';
        if (s.stack !== undefined && s.stack !== null && !(Number.isSafeInteger(s.stack) && s.stack >= nextCfg.bb && s.stack <= MAX_STACK)) return 'bad_seats';
      }
    }
    this.name = nextName;
    this.config = nextCfg;
    while (this.seats.length < n) this.seats.push(blankSeat(this.seats.length));
    this.seats.length = n;
    if (seats) {
      seats.forEach((s, i) => {
        const seat = this.seats[i];
        if (seat.kind !== 'human' && s.kind) { seat.kind = s.kind; seat.userId = null; }
        if (s.botProfile !== undefined) seat.botProfile = s.botProfile;
        if (s.stack !== undefined) seat.startStack = s.stack;
      });
    }
    this.config.seatStacks = this.seats.some((s) => s.startStack != null) ? this.seats.map((s) => s.startStack ?? null) : null;
    this.save();
    this.broadcast();
    return null;
  }

  /* ───────── 게임 시작 / 복구 ───────── */
  makeGame() {
    const c = this.config;
    const players = this.seats.map((s) => ({
      name: s.kind === 'human' ? this.nick(s.userId) : this.botName(s), stack: s.stack, isHuman: s.kind === 'human', profile: s.botProfile || 'gto',
    }));
    const g = new H.Game({ players, sb: c.sb, bb: c.bb, ante: c.ante, bbAnte: c.bbAnte, mode: c.mode, levelHands: c.levelHands, autoRebuy: c.autoRebuy, buttonSeat: c.buttonSeat });
    this.game = g;
    g.on((ev) => {
      if (ev.type === 'rebuy') { const s = this.seats[ev.player.id]; if (s) { s.buyInTotal += ev.amount; s.rebuys = ev.player.rebuys; } }
      this.pushEvent(ev);
    });
    return g;
  }

  start(uid) {
    if (!this.isHost(uid)) return 'not_host';
    if (this.status !== 'waiting') return 'bad_state';
    if (!this.seats.some((s) => s.kind === 'human')) return 'no_humans';
    for (const s of this.seats) {
      if (s.kind === 'open') { s.kind = 'bot'; s.userId = null; }
      s.botProfile = s.botProfile || 'gto';
      s.stack = this.seatStart(s);
      Object.assign(s, { buyInTotal: s.stack, rebuys: 0, humanStack: null, eliminatedPlace: null, pending: null, takeoverUserId: null, leftExplicit: false, sitOutReq: null });
    }
    this.makeGame();
    this.level = 0; this.handNo = 0; this.buttonSeat = -1;
    this.status = 'playing';
    this.pauseReason = null; this.pauseRequested = null;
    this.save();
    this.nextHand();
    return null;
  }

  /* 서버 재시작 후: 마지막 체크포인트(끝난 핸드)로 게임을 다시 만든다. 사람은 모두 자리 비움으로 시작 */
  restore() {
    if (this.status !== 'playing' && this.status !== 'paused') return;
    const c = this.config;
    const g = this.makeGame();
    g.level = this.level; g.applyLevel();
    g.button = this.buttonSeat; g.handNo = this.handNo;
    for (const p of g.players) {
      const s = this.seats[p.id];
      p.rebuys = s.rebuys; p.buyIn = this.seatStart(s); p.invested = p.stack;
      if (s.eliminatedPlace) { p.out = true; p.place = s.eliminatedPlace; }
      else if (p.stack === 0 && c.mode === 'cash') {
        if (p.isHuman) p.needsRebuy = true;
        else if (c.autoRebuy) { p.stack = p.buyIn; p.invested = p.stack; } else p.out = true;
      } else if (p.stack === 0) p.out = true;
    }
    this.status = 'paused';
    this.pauseReason = 'restored';
    for (const s of this.seats) if (s.kind === 'human') this.markAway(s);
    this.eventBuf = [];
    this.save();
  }

  /* ───────── 진행 ───────── */
  nextHand() {
    if (this.status !== 'playing' || !this.game) return;
    this.gen++;
    this.turn = null;
    this.applyBoundary();
    const g = this.game;
    if (g.gameOver) return this.finishGame();
    const humansInGame = this.seats.filter((s) => s.kind === 'human' && !g.players[s.seatNo].out);
    if (this.config.mode === 'tournament' && !humansInGame.length) return this.finishGame();
    if (!humansInGame.some((s) => !this.isAway(s))) return this.pauseInternal('empty');
    this.handMeta = { startedAt: this.now(), times: [], auto: new Set(), cm: new Map() };
    if (!g.startHand()) return this.finishGame();
    this.step();
  }

  step() {
    if (this.status === 'closed') return;
    const g = this.game;
    this.turn = null;
    let plan = null;
    if (!g.handOver) {
      if (g.runoutPending) plan = () => this.later(() => { g.dealNextStreet(); this.step(); }, this.ms(this.deps.runoutDelay));
      else {
        const p = g.players[g.toAct], seat = this.seats[p.id];
        if (p.isHuman && this.isAway(seat)) plan = () => this.later(() => this.autoAct(p.id), this.ms(this.deps.autoActDelay));
        else if (p.isHuman) {
          const total = this.ms(this.config.actionTimer * 1000);
          const id = ++this.turnSeq;
          this.turn = { seat: p.id, deadline: this.now() + total, total, id };
          plan = () => this.later(() => { if (this.turn && this.turn.id === id) this.autoAct(p.id); }, total);
        } else {
          plan = () => this.later(() => {
            const d = H.Strategy.decide(g, p, { iters: 400 });
            this.applyAct(p.id, d.type, d.amount, {});
          }, this.ms(this.config.botDelay));
        }
      }
    }
    this.broadcast();
    if (g.handOver) return this.onHandOver();
    plan();
  }

  autoAct(seatNo) {
    const g = this.game;
    if (!g || g.handOver || g.runoutPending || g.toAct !== seatNo) return;
    const L = g.legal(g.players[seatNo]);
    this.applyAct(seatNo, L.toCall > 0 ? 'fold' : 'check', undefined, { auto: true });
  }

  applyAct(seatNo, type, amount, { auto = false, cm } = {}) {
    const g = this.game;
    const idx = g.actions.length;
    try { g.act(seatNo, type, amount); }
    catch (e) { this.deps.log('액션 거부', this.id, seatNo, type, e.message); return 'illegal_action'; }
    this.turn = null;
    this.gen++;
    const m = this.handMeta;
    if (m) { m.times[idx] = this.now(); if (auto) m.auto.add(idx); if (cm !== undefined) m.cm.set(idx, cm); }
    this.step();
    return null;
  }

  /* 사람의 액션 요청 (WebSocket). seq = 지금까지의 액션 수 → 중복·재전송 방지 */
  humanAct(uid, msg) {
    const seat = this.seatOf(uid);
    if (!seat || seat.kind !== 'human') return 'not_seated';
    const g = this.game;
    if (!this.inGame()) return 'no_game';
    if (g.handOver || g.runoutPending || g.toAct !== seat.seatNo) return 'not_your_turn';
    if (msg.handNo !== g.handNo || msg.seq !== g.actions.length) return 'stale';
    if (msg.type === 'raise' && msg.amount === undefined) return 'bad_amount';
    return this.applyAct(seat.seatNo, msg.type, msg.amount, { cm: msg.cm });
  }

  onHandOver() {
    this.turn = null;
    this.persistHand();
    if (this.pauseRequested) { const r = this.pauseRequested; this.pauseRequested = null; return this.pauseInternal(r); }
    if (this.game.gameOver) return this.finishGame();
    if (this.config.autoNext) this.later(() => this.nextHand(), this.ms(this.config.nextDelay));
  }

  persistHand() {
    const g = this.game, m = this.handMeta || { startedAt: this.now(), times: [], auto: new Set(), cm: new Map() };
    this.syncSeats();
    this.handNo = g.handNo; this.level = g.level; this.buttonSeat = g.button;
    const hand = {
      handNo: g.handNo, buttonSeat: g.button, sb: g.sb, bb: g.bb, ante: g.ante, board: cardsText(g.board),
      result: g.result, startedAt: m.startedAt, endedAt: this.now(),
      players: g.players.filter((p) => p.inHand).map((p) => ({
        seatNo: p.id, userId: p.isHuman ? this.seats[p.id].userId : null, botProfile: p.isHuman ? null : p.profile,
        posLabel: p.posLabel, holeCards: cardsText(p.cards), shown: p.shown, startStack: p.startStack, endStack: p.stack, won: p.won,
      })),
      actions: g.actions.map((a, i) => ({
        seq: i, seatNo: a.pid, street: a.street, type: a.type, amount: a.amount, to: a.to, allIn: a.allIn, raisesBefore: a.raisesBefore,
        chartMatch: m.cm.has(i) ? m.cm.get(i) : null, auto: m.auto.has(i), at: m.times[i] || m.startedAt,
      })),
    };
    try { this.deps.store.saveHand(this, hand); } catch (e) { this.deps.log('핸드 저장 실패', this.id, g.handNo, e.message); }
  }

  syncSeats() {
    if (!this.game) return;
    for (const s of this.seats) {
      const p = this.game.players[s.seatNo];
      if (!p) continue;
      s.stack = p.stack;
      s.rebuys = p.rebuys;
      if (this.config.mode === 'tournament' && p.out && p.place) s.eliminatedPlace = p.place;
    }
  }

  setStack(p, v) { p.invested += v - p.stack; p.stack = v; }

  /* 핸드 사이: 봇 대체 · 복귀 · 넘겨받기 · 탈락 · 자리 비움 요청 적용 */
  applyBoundary() {
    const g = this.game;
    let changed = false;
    for (const seat of this.seats) {
      const p = g.players[seat.seatNo];
      const pend = seat.pending;
      seat.pending = null;
      if (pend) changed = true;
      if (pend === 'replace' && p.isHuman) {
        seat.humanStack = p.stack;
        this.setStack(p, this.seatStart(seat));
        Object.assign(p, { isHuman: false, name: this.botName(seat), profile: seat.botProfile || 'gto', needsRebuy: false, out: false });
        seat.kind = 'bot';
        if (seat.leftExplicit) { seat.userId = null; seat.humanStack = null; }
        seat.leftExplicit = false;
        this.emitSeat(seat, 'replaced');
      } else if (pend === 'return' && !p.isHuman && seat.userId && this.connected(seat.userId)) {
        this.setStack(p, seat.humanStack ?? this.seatStart(seat));
        seat.humanStack = null;
        Object.assign(p, { isHuman: true, name: this.nick(seat.userId), out: false, needsRebuy: p.stack === 0 });
        seat.kind = 'human';
        this.emitSeat(seat, 'returned');
      } else if (pend === 'takeover' && seat.takeoverUserId && this.connected(seat.takeoverUserId) && !p.isHuman) {
        const uid = seat.takeoverUserId;
        this.setStack(p, this.seatStart(seat));
        Object.assign(p, { isHuman: true, name: this.nick(uid), out: false, needsRebuy: false, rebuys: 0, buyIn: this.seatStart(seat) });
        Object.assign(seat, { kind: 'human', userId: uid, humanStack: null, buyInTotal: p.stack, rebuys: 0 });
        this.emitSeat(seat, 'tookOver');
      } else if (pend === 'eliminate' && !p.out) {
        const remaining = g.players.filter((q) => !q.out).length;
        p.invested -= p.stack; p.stack = 0; p.out = true; p.place = remaining; p.needsRebuy = false;
        seat.eliminatedPlace = remaining;
        seat.leftExplicit = false;
        this.pushEvent({ type: 'eliminated', player: p, place: remaining });
        const left = g.players.filter((q) => !q.out);
        if (left.length === 1 && !g.gameOver) { left[0].place = 1; g.gameOver = true; this.pushEvent({ type: 'gameOver', winner: left[0] }); }
      }
      seat.takeoverUserId = null;
      if (seat.sitOutReq === 'out' && p.isHuman) { p.out = true; p.needsRebuy = false; changed = true; }
      else if (seat.sitOutReq === 'in' && p.isHuman && this.config.mode === 'cash') { p.out = false; p.needsRebuy = p.stack === 0; changed = true; }
      seat.sitOutReq = null;
    }
    if (changed) { this.syncSeats(); this.save(); }
  }

  finishGame() {
    this.gen++;
    this.turn = null;
    this.syncSeats();
    for (const s of this.seats) {
      if (s.kind === 'bot' && s.userId) { if (this.connected(s.userId)) s.kind = 'human'; else s.userId = null; }
      else if (s.kind === 'human' && !this.connected(s.userId)) Object.assign(s, { kind: 'open', userId: null });
      Object.assign(s, { pending: null, takeoverUserId: null, humanStack: null, awaySince: null, leftExplicit: false });
    }
    this.status = 'waiting';
    this.pauseReason = null; this.pauseRequested = null;
    this.save();
    this.broadcast();   // this.game 은 결과 표시용으로 남겨 둔다 (새로 시작하면 교체)
  }

  /* ───────── 일시정지 / 다음 핸드 / 리바이 / 방장 기능 ───────── */
  pauseInternal(reason) {
    this.gen++;
    this.turn = null;
    this.status = 'paused';
    this.pauseReason = reason;
    this.save();
    this.broadcast();
  }
  resumeInternal() {
    this.status = 'playing';
    this.pauseReason = null;
    this.save();
    this.nextHand();
  }

  pause(uid) {
    if (!this.isHost(uid)) return 'not_host';
    if (this.status !== 'playing') return 'bad_state';
    if (this.game.handOver) this.pauseInternal('host');
    else { this.pauseRequested = 'host'; this.broadcast(); }
    return null;
  }

  resume(uid) {
    if (this.status === 'playing' && this.pauseRequested) {
      if (!this.isHost(uid)) return 'not_host';
      this.pauseRequested = null; this.broadcast(); return null;
    }
    if (this.status !== 'paused') return 'bad_state';
    const seat = this.seatOf(uid);
    const seatedHuman = !!seat && seat.kind === 'human';
    if (!this.isHost(uid) && !(seatedHuman && this.pauseReason !== 'host')) return 'not_host';
    this.resumeInternal();
    return null;
  }

  next(uid) {
    if (!this.isHost(uid)) return 'not_host';
    if (this.status !== 'playing' || !this.game || !this.game.handOver) return 'bad_state';
    this.nextHand();
    return null;
  }

  rebuy(uid) {
    const seat = this.seatOf(uid);
    if (!seat || seat.kind !== 'human' || !this.inGame()) return 'not_seated';
    if (this.config.mode !== 'cash') return 'bad_state';
    const p = this.game.players[seat.seatNo];
    if (!p.needsRebuy && !(p.out && p.stack === 0)) return 'bad_state';
    this.game.rebuy(p.id);
    this.syncSeats();
    this.save();
    this.broadcast();
    return null;
  }

  sitOut(uid, out) {
    const seat = this.seatOf(uid);
    if (!seat || seat.kind !== 'human' || !this.inGame()) return 'not_seated';
    if (this.config.mode !== 'cash') return 'bad_state';
    seat.sitOutReq = out ? 'out' : 'in';
    this.broadcast();
    return null;
  }

  kick(uid, targetId) {
    if (!this.isHost(uid)) return 'not_host';
    if (targetId === uid) return 'bad_target';
    this.banned.add(targetId);
    const conns = this.leave(targetId);
    this.deps.onKick(targetId, this, conns);
    return null;
  }

  lock(uid, locked) {
    if (!this.isHost(uid)) return 'not_host';
    this.locked = locked;
    this.save();
    this.broadcast();
    return null;
  }

  close(reason) {
    if (this.status === 'closed') return;
    this.status = 'closed';
    this.closedAt = this.now();
    this.gen++;
    this.turn = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.awayTimers.clear();
    this.syncSeats();
    this.save();
    for (const m of this.members.values()) for (const c of m.conns) c.send({ t: 'room.closed', roomId: this.id, reason });
    const memberIds = [...this.members.keys()];
    this.members.clear();
    this.deps.onClosed(this, memberIds);
  }

  /* ───────── 상태 전송 ───────── */
  viewFor(uid) {
    const seat = this.seatOf(uid);
    const viewerSeat = seat && seat.kind === 'human' ? seat.seatNo : -1;
    return {
      room: {
        id: this.id, name: this.name, status: this.status, pauseReason: this.status === 'paused' ? this.pauseReason : null,
        pauseRequested: !!this.pauseRequested, locked: this.locked, hostUserId: this.hostUserId, hostNickname: this.nick(this.hostUserId),
        config: Object.assign({}, this.config), createdAt: this.createdAt,
      },
      seats: this.seats.map((s) => ({
        seatNo: s.seatNo, kind: s.kind, userId: s.userId ?? null, nickname: this.nick(s.userId),
        botProfile: s.kind !== 'human' ? (s.botProfile || 'gto') : null, startStack: s.startStack,
        away: s.kind === 'human' && this.isAway(s), pending: s.pending, eliminatedPlace: s.eliminatedPlace,
      })),
      members: [...this.members.entries()].map(([id, m]) => { const st = this.seatOf(id); return { userId: id, nickname: m.nickname, seatNo: st ? st.seatNo : null }; }),
      me: { userId: uid, seatNo: viewerSeat >= 0 ? viewerSeat : null, ownSeat: seat ? seat.seatNo : null, isHost: this.isHost(uid) },
      game: gameView(this.game, viewerSeat),
      turn: this.turn ? { seat: this.turn.seat, deadline: this.turn.deadline, total: this.turn.total } : null,
      serverTime: this.now(),
    };
  }

  broadcast() {
    const events = this.eventBuf;
    this.eventBuf = [];
    for (const [uid, m] of this.members) {
      if (!m.conns.size) continue;
      const msg = { t: 'state', state: this.viewFor(uid), events };
      for (const c of m.conns) c.send(msg);
    }
  }

  summary() {
    return {
      id: this.id, name: this.name, status: this.status, hostUserId: this.hostUserId, numSeats: this.config.numSeats, mode: this.config.mode,
      humans: this.seats.filter((s) => s.kind === 'human').length, members: this.members.size,
      handNo: this.game ? this.game.handNo : this.handNo, createdAt: this.createdAt,
    };
  }
}

module.exports = { Room };
