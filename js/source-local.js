/* 로컬 게임 진행 소스 (UI 독립): 엔진 + 봇 + 진행 스케줄 + 액션 타이머 + 일시정지
 *
 * UI는 source.game 을 읽어서 그리기만 하고, 진행은 이 소스가 맡는다.
 * 멀티플레이에서는 같은 인터페이스의 원격 소스가 서버 상태를 제공한다.
 *
 * 인터페이스
 *   game            읽기 전용으로 쓰는 엔진 상태 (H.Game)
 *   on(fn)          fn(ev, game) — 아래 이벤트 수신
 *   start()         첫 핸드 시작
 *   next()          다음 핸드 시작 (리바이가 필요하면 멈춤, autoRebuyHuman 이면 자동 리바이)
 *   act(type, amt[, meta])  사람 액션 (내 차례가 아니거나 일시정지면 무시, false 반환). meta.cm(차트 일치)은 원격 소스만 사용
 *   rebuy(), sitOut()  사람 리바이 / 관전 후 다음 핸드
 *   setPaused(bool), paused
 *   me(), isMyTurn(), timer ({ seat, left, total } | null)
 *   stop()          예약된 진행을 모두 무효화 (새 게임 시작 전에 호출)
 *
 * 이벤트
 *   엔진 이벤트 그대로: level, handStart, action, street, runout, refund, handEnd, eliminated, rebuy, gameOver
 *   진행 이벤트:
 *     newHand            핸드가 시작되어 첫 액션 직전 (UI의 핸드별 상태 초기화 지점)
 *     render             상태가 바뀜 → 다시 그리기
 *     turn {player}      사람 차례 시작
 *     handOver           핸드 종료 (같은 핸드에 여러 번 올 수 있음 → UI는 중복 집계 방지)
 *     tick {left,total}  액션 타이머 1초 경과
 *     timeout {action}   시간 초과. UI가 이 이벤트에서 직접 액션하지 않으면 소스가 그 액션을 수행
 *     actError {error}   엔진이 액션을 거부
 */
(function (root) {
  'use strict';
  const H = root.Holdem;

  class LocalSource {
    constructor(opts) {
      this.opts = Object.assign({
        game: null,            // H.Game 설정 (players, sb, bb, ...)
        botDelay: 800,         // 봇 액션 간격 (ms)
        botIters: 500,         // 봇 에쿼티 계산 반복 수
        runoutDelay: 1000,     // 올인 런아웃 한 장 간격 (ms)
        autoNext: false,       // 핸드 종료 후 자동으로 다음 핸드
        nextDelay: 2500,       // 자동 다음 핸드 대기 (ms)
        resumeDelay: 600,      // 핸드 종료 상태에서 일시정지 해제 시 다음 핸드 대기 (ms)
        actionTimer: 0,        // 사람 액션 제한 시간 (초, 0=무제한)
        autoRebuyHuman: false, // 사람 칩이 0이면 다음 핸드에서 자동 리바이
      }, opts);
      this.game = new H.Game(this.opts.game);
      this.listeners = [];
      this.gen = 0;          // 예약 작업 세대 — 바뀌면 이전 예약은 무시
      this.turnId = 0;       // 사람 차례 식별 — 시간 초과 처리가 다른 차례에 적용되지 않게
      this.paused = false;
      this.stopped = false;
      this.timer = null;
      this.timerInt = null;
      this.game.on((ev) => this.emit(ev));
    }

    on(fn) { this.listeners.push(fn); }
    emit(ev) { for (const fn of this.listeners) fn(ev, this.game); }

    me() { return this.game.players.find((p) => p.isHuman) || null; }
    isMyTurn() {
      const g = this.game, me = this.me();
      return !!(me && !g.handOver && !g.runoutPending && g.toAct === me.id);
    }

    schedule(fn, ms) {
      const gen = this.gen;
      setTimeout(() => { if (gen === this.gen && !this.paused && !this.stopped) fn(); }, ms);
    }

    stop() { this.stopped = true; this.gen++; this.clearTimer(); }

    start() { this.next(); }

    next() {
      if (this.stopped) return;
      this.gen++;
      this.clearTimer();
      const me = this.me();
      if (me && me.needsRebuy) {
        if (this.opts.autoRebuyHuman) this.game.rebuy(me.id);
        else { this.emit({ type: 'render' }); return; }
      }
      if (!this.game.startHand()) { this.emit({ type: 'render' }); return; }
      this.emit({ type: 'newHand' });
      this.step();
    }

    step() {
      if (this.stopped) return;
      this.clearTimer();
      this.emit({ type: 'render' });
      const g = this.game;
      if (g.handOver) { this.onHandOver(); return; }
      if (this.paused) return;
      if (g.runoutPending) { this.schedule(() => { g.dealNextStreet(); this.step(); }, this.opts.runoutDelay); return; }
      const p = g.players[g.toAct];
      if (p.isHuman) { this.beginTurn(p); return; }
      this.schedule(() => {
        const d = H.Strategy.decide(g, p, { iters: this.opts.botIters });
        this.doAct(p, d.type, d.amount);
      }, this.opts.botDelay);
    }

    beginTurn(p) {
      const id = ++this.turnId;
      this.emit({ type: 'turn', player: p });
      const total = +this.opts.actionTimer;
      if (!(total > 0) || this.stopped || id !== this.turnId) return;
      this.timer = { seat: p.id, left: total, total };
      this.timerInt = setInterval(() => {
        this.timer.left--;
        this.emit({ type: 'tick', left: this.timer.left, total });
        if (this.timer.left > 0) return;
        this.clearTimer();
        const action = this.game.legal(p).toCall > 0 ? 'fold' : 'check';
        this.emit({ type: 'timeout', action });
        // UI가 처리하지 않았으면 직접 수행 (같은 차례일 때만)
        if (id === this.turnId && this.isMyTurn()) this.act(action);
      }, 1000);
    }

    clearTimer() {
      if (this.timerInt) clearInterval(this.timerInt);
      this.timerInt = null;
      this.timer = null;
    }

    act(type, amount) {
      if (!this.isMyTurn() || this.paused || this.stopped) return false;
      this.clearTimer();
      const me = this.me();
      if (type === 'raise' && amount >= this.game.legal(me).maxTo) type = 'allin';
      return this.doAct(me, type, amount);
    }

    doAct(p, type, amount) {
      try { this.game.act(p.id, type, amount); }
      catch (error) { this.emit({ type: 'actError', error }); return false; }
      this.turnId++;
      this.step();
      return true;
    }

    onHandOver() {
      this.clearTimer();
      this.emit({ type: 'handOver' });
      const g = this.game, me = this.me();
      if (g.gameOver) return;
      if (me && me.needsRebuy && !this.opts.autoRebuyHuman) return;
      if (this.opts.autoNext) this.schedule(() => this.next(), this.opts.nextDelay);
    }

    rebuy() { const me = this.me(); if (me) this.game.rebuy(me.id); this.next(); }
    sitOut() { const me = this.me(); if (me) this.game.sitOut(me.id); this.next(); }

    setPaused(v) {
      v = !!v;
      if (v === this.paused) return;
      this.paused = v;
      if (v) { this.emit({ type: 'render' }); return; }
      if (this.game.handOver) {
        this.emit({ type: 'render' });
        if (this.opts.autoNext && !this.game.gameOver) this.schedule(() => this.next(), this.opts.resumeDelay);
      } else this.step();
    }
  }

  H.LocalSource = LocalSource;
})(typeof window !== 'undefined' ? window : globalThis);
