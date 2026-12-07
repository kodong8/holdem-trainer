/* 원격 게임 진행 소스: 서버(WebSocket) 상태를 LocalSource 와 같은 인터페이스로 제공
 *
 * - game: 서버가 보낸 "내게 보이는 상태"를 H.Game 프로토타입 객체에 채운 것 (객체는 계속 같은 것을 재사용)
 *         → 기존 화면·가이드·힌트·통계 코드가 game.legal(), pot(), livePlayers() 등을 그대로 쓸 수 있다
 * - 내 좌석은 state.me.seatNo. 사람 여러 명이 isHuman 이므로 "나"는 me() 로만 판단한다
 *
 * 추가 인터페이스 (멀티 전용)
 *   state            서버가 보낸 방 전체 상태 (room, seats, members, me, game, turn)
 *   user             로그인한 사용자 { id, nickname, role }
 *   send(msg)        방 관련 메시지 전송 (room.update, seat.take, kick …)
 *   isHost()
 * 추가 이벤트: hello, roomCreated {roomId}, serverError {code, ref}, kicked, roomClosed {reason}, roomLeft,
 *            conn {status}, seat {seat, change, nickname}
 */
(function (root) {
  'use strict';
  const H = root.Holdem;

  /* ───── 서버 상태 정리 (심층 방어) ─────
   * 서버는 이미 검증된 값만 보내지만, 화면 코드가 클래스 이름·속성에 쓰는 값은 여기서 한 번 더
   * 형식·허용 목록으로 걸러 낸다. 알 수 없는 값은 안전한 기본값으로 바꾼다.
   */
  const NUM = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const STR = (x, max = 40) => (typeof x === 'string' ? x.slice(0, max) : '');
  const ENUM = (x, list, d) => (list.includes(x) ? x : d);
  const CARDS = (a) => (Array.isArray(a) ? a.filter((c) => Number.isInteger(c) && c >= 0 && c < 52).slice(0, 7) : []);
  const POS_RE = /^[A-Z0-9+\/]{1,7}$/;   // BTN, UTG+2, BTN/SB …
  const ACT_TYPES = ['post', 'fold', 'check', 'call', 'bet', 'raise', 'allin'];
  const STREETS = ['idle', 'preflop', 'flop', 'turn', 'river', 'showdown'];
  const P_NUM = ['id', 'stack', 'bet', 'total', 'won', 'net', 'buyIn', 'rebuys', 'startStack', 'nCards'];
  const P_BOOL = ['isHuman', 'folded', 'allIn', 'inHand', 'out', 'shown', 'needsRebuy', 'hasActed', 'canRaise'];
  const G_NUM = ['handNo', 'button', 'sb', 'bb', 'ante', 'level', 'currentBet', 'minRaise', 'raiseCount'];
  const G_BOOL = ['handOver', 'runoutPending', 'gameOver'];

  function cleanGame(g) {
    if (!g || typeof g !== 'object') return null;
    const profiles = H.Strategy && H.Strategy.PROFILES ? Object.keys(H.Strategy.PROFILES) : ['gto'];
    for (const k of G_NUM) g[k] = NUM(g[k]);
    for (const k of G_BOOL) g[k] = !!g[k];
    g.street = ENUM(g.street, STREETS, 'idle');
    g.board = CARDS(g.board);
    if (g.toAct != null) g.toAct = NUM(g.toAct);
    g.players = Array.isArray(g.players) ? g.players.slice(0, 10) : [];
    g.players.forEach((p, i) => {
      for (const k of P_NUM) p[k] = NUM(p[k]);
      for (const k of P_BOOL) p[k] = !!p[k];
      p.id = i;
      p.name = STR(p.name, 20);
      p.posLabel = POS_RE.test(p.posLabel || '') ? p.posLabel : '';
      p.profile = ENUM(p.profile, profiles, 'gto');
      p.cards = CARDS(p.cards);
      p.best5 = p.best5 ? CARDS(p.best5) : null;
      p.handName = STR(p.handName);
      p.place = p.place == null ? null : NUM(p.place);
      if (p.lastAction) p.lastAction = { type: ENUM(p.lastAction.type, ACT_TYPES, 'check'), to: NUM(p.lastAction.to), amount: NUM(p.lastAction.amount) };
    });
    g.actions = Array.isArray(g.actions) ? g.actions : [];
    for (const a of g.actions) { a.type = ENUM(a.type, ACT_TYPES, 'check'); a.street = ENUM(a.street, STREETS, 'preflop'); a.pid = NUM(a.pid); }
    if (g.result) for (const pt of g.result.pots || []) { pt.amount = NUM(pt.amount); pt.handName = STR(pt.handName); pt.winners = (pt.winners || []).map(NUM); }
    return g;
  }

  class RemoteSource {
    /* transport: { send(obj) → bool, close() }. 브라우저에서는 RemoteSource.connect() 사용 */
    constructor({ roomId = null, transport = null } = {}) {
      this.roomId = roomId;
      this.transport = transport;
      this.listeners = [];
      this.state = null;
      this.user = null;
      this.myRooms = [];
      this.history = [];
      this.game = this.blankGame();
      this.timer = null;
      this.timerInt = null;
      this.lastHand = 0;
      this.overNotified = 0;
      this.turnKey = null;
      this.sentKey = null;
      this.clockOffset = 0;
      this.connStatus = 'connecting';
    }

    static connect(roomId) {
      const src = new RemoteSource({ roomId });
      const conn = new H.Net.Connection({ onMessage: (m) => src.receive(m), onStatus: (s, d) => src.onConn(s, d) });
      src.transport = conn;
      conn.connect();
      return src;
    }

    blankGame() {
      const g = Object.create(H.Game.prototype);
      Object.assign(g, {
        players: [], board: [], actions: [], handNo: 0, street: 'idle', handOver: true, runoutPending: false, gameOver: false,
        toAct: null, button: -1, sb: 0, bb: 1, ante: 0, level: 0, currentBet: 0, minRaise: 0, result: null,
        cfg: { mode: 'cash', levelHands: 10 }, order: [], streetAggressor: {}, history: this.history, listeners: [],
      });
      return g;
    }

    on(fn) { this.listeners.push(fn); }
    // 한 화면 처리기의 오류가 다른 처리기(로비·대기실 등)를 막지 않도록 분리
    emit(ev) { for (const fn of this.listeners) { try { fn(ev, this.game); } catch (e) { console.error(e); } } }
    send(msg) { return this.transport ? this.transport.send(msg) : false; }

    /* ───── 상태 조회 ───── */
    get paused() { return !!this.state && this.state.room.status === 'paused'; }
    isHost() { return !!this.state && this.state.me.isHost; }
    mySeat() { return this.state && this.state.me.seatNo != null ? this.state.me.seatNo : null; }
    me() { const s = this.mySeat(); return s != null && this.game.players[s] ? this.game.players[s] : null; }
    isMyTurn() {
      const g = this.game, me = this.me(), st = this.state;
      return !!(me && st && st.room.status !== 'closed' && !g.handOver && !g.runoutPending && g.toAct === me.id && st.turn && st.turn.seat === me.id);
    }
    seatInfo(i) { return this.state && this.state.seats[i] ? this.state.seats[i] : null; }

    /* ───── 수신 ───── */
    onConn(status, delay) {
      this.connStatus = status;
      if (status === 'open' && this.roomId) this.send({ t: 'room.join', roomId: this.roomId });
      this.emit({ type: 'conn', status, delay });
      if (status === 'unauthenticated' || status === 'revoked') H.Net.goLogin();
    }

    receive(m) {
      switch (m.t) {
        case 'hello':
          this.user = m.user; this.myRooms = m.rooms || [];
          this.emit({ type: 'hello' });
          if (this.roomId && !(this.transport && this.transport.url)) this.send({ t: 'room.join', roomId: this.roomId });
          break;
        case 'state': this.apply(m.state, m.events || []); break;
        case 'room.created': this.roomId = m.roomId; this.emit({ type: 'roomCreated', roomId: m.roomId }); break;
        case 'error':
          if (m.ref === 'act') { this.sentKey = null; this.emit({ type: 'actError', error: { message: H.Net ? H.Net.errorText(m.code) : m.code, code: m.code } }); }
          this.emit({ type: 'serverError', code: m.code, ref: m.ref });
          break;
        case 'kicked': this.roomId = null; this.clearTimer(); this.emit({ type: 'kicked' }); break;
        case 'room.closed': this.roomId = null; this.clearTimer(); this.emit({ type: 'roomClosed', reason: m.reason }); break;
        case 'room.left': this.roomId = null; this.clearTimer(); this.emit({ type: 'roomLeft' }); break;
        case 'sessionRevoked': this.emit({ type: 'conn', status: 'revoked' }); break;
        default: break;
      }
    }

    apply(st, events) {
      const g = this.game;
      this.state = st;
      this.clockOffset = st.serverTime - Date.now();
      if (st.game) {
        Object.assign(g, cleanGame(st.game));
        g.history = this.history;
        g.listeners = [];
      } else if (g.handNo) {
        Object.assign(g, this.blankGame());
      }
      // 새 핸드
      if (g.handNo && g.handNo !== this.lastHand) {
        if (g.handNo < this.lastHand) this.history.length = 0;   // 새 게임
        this.lastHand = g.handNo;
        this.turnKey = null;
        this.emit({ type: 'newHand' });
      }
      for (const ev of events) { const e = this.convert(ev); if (e) this.emit(e); }
      this.updateTimer();
      this.emit({ type: 'render' });
      if (g.handNo && g.handOver && this.overNotified !== g.handNo && g.result) {
        this.overNotified = g.handNo;
        this.recordHistory();
        this.emit({ type: 'handOver' });
      }
      if (this.isMyTurn()) {
        const key = g.handNo + ':' + g.actions.length;
        if (key !== this.turnKey) { this.turnKey = key; this.emit({ type: 'turn', player: this.me() }); }
      }
    }

    /* 서버 공개 이벤트 → 엔진 이벤트 모양 (player 객체 연결) */
    convert(ev) {
      const P = (id) => this.game.players[id] || { id, name: '?', posLabel: '' };
      switch (ev.type) {
        case 'action': return { type: 'action', rec: ev.rec, player: P(ev.pid) };
        case 'eliminated': return { type: 'eliminated', player: P(ev.pid), place: ev.place };
        case 'rebuy': return { type: 'rebuy', player: P(ev.pid), amount: ev.amount };
        case 'gameOver': return { type: 'gameOver', winner: P(ev.pid) };
        default: return ev;
      }
    }

    recordHistory() {
      const g = this.game;
      this.history.push({
        handNo: g.handNo, button: g.button, board: g.board.slice(),
        players: g.players.filter((p) => p.inHand).map((p) => ({ id: p.id, name: p.name, pos: p.posLabel, cards: p.cards.slice(), net: p.net, shown: p.shown, handName: p.handName })),
        actions: g.actions.slice(), result: g.result,
      });
      if (this.history.length > 200) this.history.shift();
    }

    /* 액션 타이머: 서버 마감 시각 기준으로 남은 초를 표시 (처리는 서버가 함) */
    updateTimer() {
      const t = this.state && this.state.turn;
      if (!t) { this.clearTimer(); return; }
      const calc = () => Math.max(0, Math.ceil((t.deadline - (Date.now() + this.clockOffset)) / 1000));
      this.timer = { seat: t.seat, left: calc(), total: Math.round(t.total / 1000) };
      if (this.timerInt) clearInterval(this.timerInt);
      this.timerInt = setInterval(() => {
        if (!this.timer) return;
        this.timer.left = calc();
        this.emit({ type: 'tick', left: this.timer.left, total: this.timer.total });
        if (this.timer.left <= 0) { clearInterval(this.timerInt); this.timerInt = null; }
      }, 1000);
    }
    clearTimer() { if (this.timerInt) clearInterval(this.timerInt); this.timerInt = null; this.timer = null; }

    /* ───── 조작 (LocalSource 와 같은 이름) ───── */
    start() {}
    act(type, amount, meta = {}) {
      if (!this.isMyTurn()) return false;
      const g = this.game;
      const key = g.handNo + ':' + g.actions.length;
      if (this.sentKey === key) return false;          // 같은 차례에 두 번 보내지 않음
      this.sentKey = key;
      const msg = { t: 'act', handNo: g.handNo, seq: g.actions.length, type };
      if (type === 'raise') msg.amount = Math.max(0, Math.round(+amount || 0));
      if (typeof meta.cm === 'boolean') msg.cm = meta.cm;
      return this.send(msg);
    }
    next() { this.send({ t: 'game.next' }); }
    rebuy() { this.send({ t: 'rebuy' }); }
    sitOut() { this.send({ t: 'sitOut' }); }
    sitIn() { this.send({ t: 'sitIn' }); }
    setPaused(v) { this.send({ t: v ? 'game.pause' : 'game.resume' }); }
    stop() { this.clearTimer(); if (this.transport) this.transport.close(); }
  }

  H.RemoteSource = RemoteSource;
})(typeof window !== 'undefined' ? window : globalThis);
