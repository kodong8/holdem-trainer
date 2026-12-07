/* 노리밋 텍사스 홀덤 게임 엔진 (UI 독립, 동기식 상태 머신)
 *
 * 흐름: startHand() → [toAct 플레이어가 act()] 반복 → 스트리트 자동 진행
 *       올인 런아웃이면 runoutPending=true → dealNextStreet()를 호출해 한 장씩 오픈
 *       핸드 종료 시 handOver=true, result에 결과
 *
 * 규칙 반영: 블라인드/앤티/BB앤티, 헤즈업 블라인드 규칙, 최소 레이즈,
 *           불완전 올인 레이즈 시 리오픈 금지, 사이드팟, 언콜드 벳 반환,
 *           홀수 칩은 버튼 왼쪽부터, 토너먼트 블라인드 레벨업
 */
(function (root) {
  'use strict';
  const H = root.Holdem;
  const Ev = H.Evaluator;

  const BLIND_MULT = [1, 1.5, 2, 3, 4, 6, 8, 10, 15, 20, 30, 40, 60, 80, 100, 150, 200, 300, 400];
  const NEXT_STREET = { preflop: 'flop', flop: 'turn', turn: 'river' };

  class Game {
    constructor(cfg) {
      this.cfg = Object.assign({
        sb: 50, bb: 100, ante: 0, bbAnte: false,
        mode: 'cash', levelHands: 10, autoRebuy: true, buttonSeat: -1,
      }, cfg);
      this.level = 0;
      this.applyLevel();
      this.players = cfg.players.map((pc, i) => ({
        id: i, name: pc.name, isHuman: !!pc.isHuman, profile: pc.profile || 'gto',
        stack: pc.stack, buyIn: pc.stack, invested: pc.stack, rebuys: 0,
        cards: [], bet: 0, total: 0, folded: true, allIn: false, hasActed: false, canRaise: true,
        out: false, inHand: false, posKey: null, posLabel: '', lastAction: null,
        startStack: pc.stack, shown: false, won: 0, place: null, needsRebuy: false,
      }));
      this.button = -1;
      this.handNo = 0;
      this.street = 'idle';
      this.board = [];
      this.actions = [];
      this.handOver = true;
      this.gameOver = false;
      this.result = null;
      this.runoutPending = false;
      this.history = [];
      this.listeners = [];
    }

    on(fn) { this.listeners.push(fn); }
    emit(ev) { for (const fn of this.listeners) fn(ev, this); }

    applyLevel() {
      const m = BLIND_MULT[this.level];
      const round = (x) => (x <= 0 ? 0 : Math.max(1, Math.round(x)));
      this.sb = round(this.cfg.sb * m);
      this.bb = round(this.cfg.bb * m);
      this.ante = round(this.cfg.ante * m);
    }

    seated() { return this.players.filter((p) => !p.out && p.stack > 0); }
    livePlayers() { return this.players.filter((p) => p.inHand && !p.folded); }
    pot() { let s = 0; for (const p of this.players) s += p.total; return s; }
    currentBets() { let s = 0; for (const p of this.players) s += p.bet; return s; }

    nextSeat(fromId, pred) {
      const n = this.players.length;
      for (let k = 1; k <= n; k++) {
        const p = this.players[(((fromId + k) % n) + n) % n];
        if (pred(p)) return p;
      }
      return null;
    }

    /* ───────── 핸드 시작 ───────── */
    startHand() {
      const seated = this.seated();
      if (seated.length < 2) { this.gameOver = true; return false; }
      this.handNo++;
      if (this.cfg.mode === 'tournament' && this.handNo > 1 && (this.handNo - 1) % this.cfg.levelHands === 0 && this.level < BLIND_MULT.length - 1) {
        this.level++;
        this.applyLevel();
        this.emit({ type: 'level', level: this.level, sb: this.sb, bb: this.bb, ante: this.ante });
      }
      const alive = (p) => !p.out && p.stack > 0;
      if (this.button < 0) {
        const want = this.cfg.buttonSeat;
        const cand = want >= 0 && this.players[want] && alive(this.players[want]) ? this.players[want] : seated[H.Cards.randInt(seated.length)];
        this.button = cand.id;
      } else {
        this.button = this.nextSeat(this.button, alive).id;
      }
      for (const p of this.players) {
        Object.assign(p, {
          cards: [], bet: 0, total: 0, folded: true, allIn: false, hasActed: false, canRaise: true,
          inHand: false, lastAction: null, posKey: null, posLabel: '', shown: false, won: 0,
          startStack: p.stack, score: null, handName: '', best5: null,
        });
      }
      // 버튼부터 시계방향 순서
      const order = [this.players[this.button]];
      for (let cur = this.nextSeat(this.button, alive); cur.id !== this.button; cur = this.nextSeat(cur.id, alive)) order.push(cur);
      const n = order.length;
      order.forEach((p, idx) => {
        p.inHand = true; p.folded = false;
        if (n === 2) {
          p.posKey = idx === 0 ? 'HU_BTN' : 'BB';
          p.posLabel = idx === 0 ? 'BTN/SB' : 'BB';
        } else if (idx < 3) {
          p.posKey = ['BTN', 'SB', 'BB'][idx];
          p.posLabel = p.posKey;
        } else {
          const dist = n - idx; // 버튼까지 남은 칸
          p.posKey = Math.min(dist, 7);
          if (idx === 3 && (n >= 6 || dist > 3)) p.posLabel = 'UTG';
          else if (dist <= 3) p.posLabel = ['CO', 'HJ', 'LJ'][dist - 1];
          else p.posLabel = 'UTG+' + (idx - 3);
        }
      });
      this.order = order.map((p) => p.id);
      this.deck = new H.Cards.Deck();
      for (let r = 0; r < 2; r++) for (let k = 1; k <= n; k++) order[k % n].cards.push(this.deck.deal());

      this.board = [];
      this.actions = [];
      this.street = 'preflop';
      this.handOver = false;
      this.result = null;
      this.runoutPending = false;
      this.raiseCount = 0;
      this.openerPid = null;
      this.lastAggressorPid = null;
      this.streetAggressor = {};
      this.handLog = [];

      const sbP = n === 2 ? order[0] : order[1];
      const bbP = n === 2 ? order[1] : order[2];
      this.sbPid = sbP.id; this.bbPid = bbP.id;
      if (this.ante > 0 && !this.cfg.bbAnte) for (const p of order) this.postDead(p, this.ante);
      this.postBlind(sbP, this.sb, 'SB');
      this.postBlind(bbP, this.bb, 'BB');
      // BB 앤티: BB가 테이블 전체 앤티(설정값)를 혼자 냄
      if (this.ante > 0 && this.cfg.bbAnte) this.postDead(bbP, this.ante);

      this.currentBet = Math.max(sbP.bet, bbP.bet);
      this.minRaise = this.bb;
      const first = n === 2 ? order[0] : order[3 % n];
      const actor = this.findActor(first.id, true);
      this.emit({ type: 'handStart', handNo: this.handNo });
      if (actor) this.toAct = actor.id;
      else this.closeRound();
      return true;
    }

    postBlind(p, amt, kind) {
      const x = Math.min(amt, p.stack);
      p.stack -= x; p.bet += x; p.total += x;
      if (p.stack === 0) p.allIn = true;
      this.actions.push({ street: 'preflop', pid: p.id, type: 'post', blind: kind, amount: x, to: p.bet, allIn: p.allIn });
    }
    postDead(p, amt) {
      const x = Math.min(amt, p.stack);
      p.stack -= x; p.total += x;
      if (p.stack === 0) p.allIn = true;
      this.actions.push({ street: 'preflop', pid: p.id, type: 'post', blind: 'ANTE', amount: x, to: p.bet, allIn: p.allIn });
    }

    /* 다음 액션할 플레이어 (없으면 null = 라운드 종료) */
    findActor(fromId, inclusive) {
      const live = this.livePlayers();
      const canAct = live.filter((p) => !p.allIn);
      if (canAct.length === 0) return null;
      if (canAct.length === 1 && canAct[0].bet >= this.currentBet) return null;
      const n = this.players.length;
      for (let k = inclusive ? 0 : 1; k <= n; k++) {
        const p = this.players[(fromId + k) % n];
        if (p.inHand && !p.folded && !p.allIn && (!p.hasActed || p.bet < this.currentBet)) return p;
      }
      return null;
    }

    legal(p) {
      const toCall = Math.max(0, Math.min(this.currentBet - p.bet, p.stack));
      const others = this.livePlayers().filter((q) => q.id !== p.id && !q.allIn);
      const maxTo = p.bet + p.stack;
      let minTo = this.currentBet === 0 ? this.bb : this.currentBet + this.minRaise;
      if (minTo > maxTo) minTo = maxTo;
      const canRaise = p.canRaise && others.length > 0 && maxTo > this.currentBet;
      return { toCall, canCheck: toCall === 0, canCall: toCall > 0, canRaise, minTo, maxTo, isBet: this.currentBet === 0 };
    }

    pay(p, x) {
      x = Math.min(x, p.stack);
      p.stack -= x; p.bet += x; p.total += x;
      if (p.stack === 0) p.allIn = true;
      return x;
    }

    /* type: fold | check | call | raise | allin   amount: 레이즈 "to" 금액 */
    act(pid, type, amount) {
      if (this.handOver || this.runoutPending) throw new Error('지금은 액션할 수 없습니다');
      if (pid !== this.toAct) throw new Error('차례가 아닙니다');
      const p = this.players[pid];
      const L = this.legal(p);
      if (type === 'fold' && L.toCall === 0) type = 'check';
      if (type === 'check' && L.toCall > 0) throw new Error('체크할 수 없습니다 (콜 금액 ' + L.toCall + ')');
      if (type === 'allin') { amount = L.maxTo; type = L.maxTo > this.currentBet && L.canRaise ? 'raise' : 'call'; }
      if (type === 'raise' && !L.canRaise) type = L.toCall > 0 ? 'call' : 'check';

      const rec = {
        street: this.street, pid, type, to: null, amount: 0, isRaise: false, full: false, allIn: false,
        raisesBefore: this.raiseCount, openerPid: this.openerPid, potBefore: this.pot(), toCall: L.toCall,
        currentBetBefore: this.currentBet,
      };

      if (type === 'fold') {
        p.folded = true;
      } else if (type === 'call') {
        rec.amount = this.pay(p, L.toCall);
        rec.to = p.bet;
      } else if (type === 'raise') {
        let to = Math.round(Number(amount));
        if (!isFinite(to)) to = L.minTo;
        to = Math.max(L.minTo, Math.min(L.maxTo, to));
        if (to <= this.currentBet) {
          type = rec.type = L.toCall > 0 ? 'call' : 'check';
          if (type === 'call') { rec.amount = this.pay(p, L.toCall); rec.to = p.bet; }
        } else {
          const wasZero = this.currentBet === 0;
          const inc = to - this.currentBet;
          const full = wasZero ? to >= this.bb : inc >= this.minRaise;
          rec.amount = this.pay(p, to - p.bet);
          for (const q of this.livePlayers()) {
            if (q.id === p.id || q.allIn) continue;
            if (full) { q.hasActed = false; q.canRaise = true; }
            else if (q.hasActed) q.canRaise = false; // 불완전 레이즈: 이미 액션한 사람은 리레이즈 불가
          }
          if (full) this.minRaise = Math.max(inc, this.bb);
          this.currentBet = to;
          this.raiseCount++;
          if (this.street === 'preflop' && this.openerPid === null) this.openerPid = pid;
          this.lastAggressorPid = pid;
          this.streetAggressor[this.street] = pid;
          rec.type = wasZero && this.street !== 'preflop' ? 'bet' : 'raise';
          rec.to = to; rec.isRaise = true; rec.full = full;
        }
      }
      p.hasActed = true;
      rec.allIn = p.allIn && type !== 'fold' && type !== 'check';
      p.lastAction = { type: rec.allIn ? 'allin' : rec.type, to: rec.to, amount: rec.amount };
      this.actions.push(rec);
      this.emit({ type: 'action', rec, player: p });

      const live = this.livePlayers();
      if (live.length === 1) { this.finishUncontested(live[0]); return rec; }
      const next = this.findActor(p.id, false);
      if (next) this.toAct = next.id;
      else this.closeRound();
      return rec;
    }

    closeRound() {
      this.toAct = null;
      for (const p of this.players) { p.bet = 0; p.hasActed = false; p.canRaise = true; }
      this.currentBet = 0;
      if (this.street === 'river') { this.showdown(); return; }
      const canAct = this.livePlayers().filter((p) => !p.allIn);
      if (canAct.length <= 1) {
        this.runoutPending = true;
        // 런아웃 들어갈 때 언콜드 금액 먼저 돌려줌 (화면 팟 표시 정확도)
        this.returnUncalled();
        this.emit({ type: 'runout' });
        return;
      }
      this.dealNextStreet();
    }

    dealNextStreet() {
      const next = NEXT_STREET[this.street];
      if (!next) { this.showdown(); return; }
      this.deck.burn();
      if (next === 'flop') this.board.push(this.deck.deal(), this.deck.deal(), this.deck.deal());
      else this.board.push(this.deck.deal());
      this.street = next;
      this.currentBet = 0;
      this.minRaise = this.bb;
      this.raiseCount = 0;
      for (const p of this.players) if (p.inHand && !p.folded && !p.allIn) p.lastAction = null;
      this.emit({ type: 'street', street: next, board: this.board.slice() });
      if (this.runoutPending) {
        if (next === 'river') { this.runoutPending = false; this.showdown(); }
        return;
      }
      const first = this.findActor(this.button, false);
      if (first) this.toAct = first.id;
      else this.closeRound();
    }

    returnUncalled() {
      const ps = this.players.filter((p) => p.inHand).sort((a, b) => b.total - a.total);
      if (ps.length < 2) return;
      const top = ps[0];
      const second = ps[1].total;
      if (top.total > second) {
        const refund = top.total - second;
        top.total -= refund;
        top.stack += refund;
        if (top.bet >= refund) top.bet -= refund;
        if (top.stack > 0) top.allIn = false;
        this.emit({ type: 'refund', pid: top.id, amount: refund });
      }
    }

    /* 각 플레이어 기여금 기준 사이드팟 계산 (순수 함수) */
    static computePots(players) {
      const live = players.filter((p) => p.inHand && !p.folded);
      const levels = [...new Set(live.map((p) => p.total))].filter((x) => x > 0).sort((a, b) => a - b);
      const pots = [];
      let prev = 0;
      for (const lvl of levels) {
        let amount = 0;
        for (const p of players) amount += Math.max(0, Math.min(p.total, lvl) - Math.min(p.total, prev));
        const eligible = live.filter((p) => p.total >= lvl).map((p) => p.id);
        if (amount > 0) {
          const last = pots[pots.length - 1];
          if (last && last.eligible.length === eligible.length) last.amount += amount;
          else pots.push({ amount, eligible });
        }
        prev = lvl;
      }
      let leftover = 0;
      for (const p of players) leftover += Math.max(0, p.total - prev);
      if (leftover > 0) {
        if (pots.length) pots[pots.length - 1].amount += leftover;
        else pots.push({ amount: leftover, eligible: live.map((p) => p.id) });
      }
      return pots;
    }

    // 버튼 왼쪽부터의 거리 (홀수 칩 배분 순서)
    seatDist(pid) {
      const n = this.players.length;
      return (pid - this.button - 1 + n * 2) % n;
    }

    showdown() {
      this.toAct = null;
      this.runoutPending = false;
      this.returnUncalled();
      this.street = 'showdown';
      const live = this.livePlayers();
      for (const p of live) {
        const seven = p.cards.concat(this.board);
        p.score = Ev.evaluate(seven);
        p.handName = Ev.describe(p.score);
        p.best5 = Ev.bestFive(seven).cards;
        p.shown = true;
      }
      const pots = Game.computePots(this.players);
      const results = [];
      pots.forEach((pot, idx) => {
        const elig = pot.eligible.map((id) => this.players[id]);
        const best = Math.max(...elig.map((p) => p.score));
        const winners = elig.filter((p) => p.score === best).sort((a, b) => this.seatDist(a.id) - this.seatDist(b.id));
        const share = Math.floor(pot.amount / winners.length);
        let rem = pot.amount - share * winners.length;
        for (const w of winners) {
          const x = share + (rem > 0 ? 1 : 0);
          if (rem > 0) rem--;
          w.stack += x; w.won += x;
        }
        results.push({ index: idx, amount: pot.amount, winners: winners.map((w) => w.id), handName: winners[0].handName, eligible: pot.eligible });
      });
      this.result = { type: 'showdown', pots: results };
      this.endHand();
    }

    finishUncontested(winner) {
      this.toAct = null;
      this.returnUncalled();
      const amount = this.pot();
      winner.stack += amount;
      winner.won += amount;
      for (const p of this.players) p.bet = 0;
      this.result = { type: 'uncontested', pots: [{ index: 0, amount, winners: [winner.id], handName: '' }] };
      this.endHand();
    }

    endHand() {
      this.handOver = true;
      for (const p of this.players) p.net = p.inHand ? p.stack - p.startStack : 0;
      this.history.push({
        handNo: this.handNo,
        button: this.button,
        board: this.board.slice(),
        players: this.players.filter((p) => p.inHand).map((p) => ({ id: p.id, name: p.name, pos: p.posLabel, cards: p.cards.slice(), net: p.net, shown: p.shown, handName: p.handName })),
        actions: this.actions.slice(),
        result: this.result,
      });
      if (this.history.length > 200) this.history.shift();
      this.emit({ type: 'handEnd', result: this.result });

      // 탈락/리바이 처리
      const busted = this.players.filter((p) => !p.out && p.stack === 0);
      if (this.cfg.mode === 'tournament') {
        const remainingBefore = this.players.filter((p) => !p.out).length;
        busted.sort((a, b) => b.startStack - a.startStack); // 시작 스택 큰 쪽이 상위
        busted.forEach((p, i) => {
          p.out = true;
          p.place = remainingBefore - (busted.length - 1 - i);
          this.emit({ type: 'eliminated', player: p, place: p.place });
        });
        const left = this.players.filter((p) => !p.out);
        if (left.length === 1) { left[0].place = 1; this.gameOver = true; this.emit({ type: 'gameOver', winner: left[0] }); }
      } else {
        for (const p of busted) {
          if (p.isHuman) { p.needsRebuy = true; }
          else if (this.cfg.autoRebuy) this.rebuy(p.id);
          else { p.out = true; this.emit({ type: 'eliminated', player: p }); }
        }
      }
    }

    rebuy(pid, amount) {
      const p = this.players[pid];
      const amt = amount || p.buyIn;
      p.stack += amt;
      p.invested += amt;
      p.rebuys++;
      p.needsRebuy = false;
      p.out = false;
      this.emit({ type: 'rebuy', player: p, amount: amt });
    }

    sitOut(pid) {
      const p = this.players[pid];
      p.needsRebuy = false;
      p.out = true;
    }
  }

  H.Game = Game;
  H.BLIND_MULT = BLIND_MULT;
})(typeof window !== 'undefined' ? window : globalThis);
