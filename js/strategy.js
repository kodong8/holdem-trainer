/* 봇 전략 (+ 사람 힌트에도 같은 로직 사용)
 *
 * 프리플랍: ranges.js 의 GTO 근사 차트를 그대로 따름 (혼합 빈도 포함).
 *           올인/큰 금액 콜은 상대 추정 레인지 대비 에쿼티 ≥ 팟 오즈로 판단.
 * 포스트플랍: 실시간 솔버는 불가능하므로 "상대 추정 레인지 대비 몬테카를로 에쿼티 +
 *           팟 오즈 + MDF(최소 방어 빈도) + 밸류/블러프 비율" 기반 휴리스틱.
 *
 * 성향(profile) 확장 포인트: PROFILES 에 파라미터만 추가하면 됨.
 *   rangeScale  : 프리플랍 레인지 폭 (1=차트 그대로, <1 타이트, >1 루즈)
 *   aggression  : 포스트플랍 벳/레이즈 빈도 배수
 *   bluffScale  : 블러프 빈도 배수
 *   callMargin  : 콜에 필요한 에쿼티 여유 (+ 면 보수적)
 *   noise       : 0~1, 무작위 액션 섞는 비율
 */
(function (root) {
  'use strict';
  const H = root.Holdem;
  const Rg = H.Ranges, Eq = H.Equity;
  const rnd = () => H.Cards.random();

  const PROFILES = {
    gto: { id: 'gto', name: 'GTO (정석)', rangeScale: 1, aggression: 1, bluffScale: 1, callMargin: 0, noise: 0 },
    // 이후 추가 예정 — UI 에는 '준비 중'으로 노출
    // tight:  { id:'tight',  name:'보수적', rangeScale:0.7, aggression:0.7, bluffScale:0.4, callMargin:0.05, noise:0 },
    // lag:    { id:'lag',    name:'공격적', rangeScale:1.4, aggression:1.5, bluffScale:1.8, callMargin:-0.03, noise:0 },
    // random: { id:'random', name:'랜덤',   rangeScale:1,   aggression:1,   bluffScale:1,   callMargin:0, noise:0.5 },
  };
  const profileOf = (p) => PROFILES[p.profile] || PROFILES.gto;

  const LATE = (pos) => pos === 'BTN' || pos === 'SB' || pos === 'HU_BTN' || pos === 1;
  const pct = (x) => (x * 100).toFixed(1) + '%';

  /* ───────── 상대 레인지 추정 (프리플랍 액션 기반) ───────── */
  function estimateRange(game, q) {
    const acts = game.actions;
    let li = -1;
    for (let i = 0; i < acts.length; i++) if (acts[i].street === 'preflop' && acts[i].pid === q.id && acts[i].type !== 'post') li = i;
    if (li < 0) return { map: Rg.ALL_RANGE, desc: '프리플랍 액션 없음 — 모든 핸드', pct: 100 };
    const a = acts[li];
    if (a.type === 'check') return { map: Rg.ALL_RANGE, desc: 'BB에서 체크 — 모든 핸드 가능', pct: 100 };
    const limpersBefore = acts.slice(0, li).filter((x) => x.street === 'preflop' && x.type === 'call' && x.raisesBefore === 0).length;
    const k = a.raisesBefore;
    let key, which;
    if (a.isRaise) {
      which = 'raise';
      if (k === 0) {
        if (limpersBefore > 0) key = q.posKey === 'BB' ? 'ISO_BB' : Rg.tighterKey(q.posKey);
        else key = a.allIn ? Rg.widerKey(q.posKey) : Rg.rfiKey(q.posKey);
      } else if (k === 1) key = Rg.vsOpenKey(game.players[a.openerPid].posKey, q.posKey);
      else if (k === 2) key = q.id === a.openerPid ? (LATE(q.posKey) ? 'VS_3BET:late' : 'VS_3BET:early') : 'COLD_3BET';
      else if (k === 3) key = 'VS_4BET';
      else key = 'VS_5BET';
    } else if (a.type === 'call') {
      which = 'call';
      if (k === 0) key = q.posKey === 'SB' ? 'LIMP_BEHIND' : 'LIMP_EST';
      else if (k === 1) key = Rg.vsOpenKey(game.players[a.openerPid].posKey, q.posKey);
      else if (k === 2) key = q.id === a.openerPid ? (LATE(q.posKey) ? 'VS_3BET:late' : 'VS_3BET:early') : 'COLD_3BET';
      else key = 'VS_4BET';
    } else {
      return { map: Rg.ALL_RANGE, desc: '알 수 없음', pct: 100 };
    }
    const ch = Rg.getChart(key);
    let map;
    if (which === 'raise') map = ch.raise;
    else {
      // 콜 레인지 = (1-레이즈빈도) × 콜빈도
      map = new Map();
      for (const [lab, c] of ch.call) map.set(lab, c * (1 - (ch.raise.get(lab) || 0)));
      // 차트상 3벳-or-폴드 자리(SB 등)에서 콜했으면 → 레이즈 레인지 + 중간 핸드로 넓게 추정
      if (Rg.rangePct(map) < 2) {
        map = new Map(ch.raise);
        for (const [lab, c] of Rg.getChart('VS_OPEN:BTN:BB').call) if (!map.has(lab)) map.set(lab, c * 0.5);
      }
    }
    // 큰 올인 콜은 레인지가 강해짐
    const p = Rg.rangePct(map);
    if (p < 0.3) return { map: Rg.ALL_RANGE, desc: '예상 밖 라인 — 넓게 추정', pct: 100 };
    return { map, desc: `${ch.title} · ${which === 'raise' ? '레이즈' : '콜'}`, pct: p, key };
  }

  function postflopKinds(game, q) {
    return game.actions
      .filter((a) => a.street !== 'preflop' && a.pid === q.id)
      .map((a) => (a.isRaise ? 'aggr' : a.type === 'call' ? 'call' : a.type === 'check' ? 'check' : null))
      .filter(Boolean);
  }

  function opponentDists(game, p) {
    const dead = new Uint8Array(52);
    for (const c of p.cards) dead[c] = 1;
    for (const c of game.board) dead[c] = 1;
    let opps = game.livePlayers().filter((q) => q.id !== p.id);
    if (game.street === 'preflop') {
      // 아직 액션 안 한 사람은 대부분 폴드할 것이므로 제외 (액션한 사람 기준)
      const acted = opps.filter((q) => q.allIn || game.actions.some((a) => a.pid === q.id && a.type !== 'post'));
      opps = acted.length ? acted : opps.slice(0, 1);
    }
    return opps.map((q) => {
      const est = estimateRange(game, q);
      let dist = Eq.buildDist(est.map, dead);
      if (!dist.total) dist = Eq.buildDist(Rg.ALL_RANGE, dead);
      const kinds = postflopKinds(game, q);
      dist = Eq.narrow(dist, game.board, kinds);
      return { player: q, est, dist, kinds };
    });
  }

  /* ───────── 프리플랍 ───────── */
  function preflopAdvice(game, p, opts) {
    const L = game.legal(p);
    const bb = game.bb;
    const hand = Rg.handClass(p.cards[0], p.cards[1]);
    const pre = game.actions.filter((a) => a.street === 'preflop' && a.type !== 'post');
    const raises = pre.filter((a) => a.isRaise);
    const limpers = pre.filter((a) => a.type === 'call' && a.raisesBefore === 0);
    const opps = game.livePlayers().filter((q) => q.id !== p.id);
    const effStack = Math.min(p.stack + p.bet, Math.max(0, ...opps.map((q) => q.stack + q.bet))) / bb;
    const pos = p.posKey;
    const nR = raises.length;
    let raise = 0, call = 0, raiseTo = 0, chartKey = null, callChartKey = null, situation = '';
    const notes = [];
    const fq = (map) => map.get(hand) || 0;

    if (nR === 0) {
      if (limpers.length === 0) {
        if (pos === 'BB') {
          situation = '모두 폴드/림프 없음 — 체크';
        } else {
          const short = effStack <= 12;
          chartKey = short ? Rg.widerKey(pos) : Rg.rfiKey(pos);
          raise = fq(Rg.getChart(chartKey).raise);
          raiseTo = short ? L.maxTo : (pos === 'SB' ? 3 : 2.5) * bb;
          situation = short ? `숏스택(${effStack.toFixed(0)}BB) 푸시/폴드` : '아무도 오픈하지 않음 → 오픈 레이즈(RFI) 판단';
        }
      } else {
        if (pos === 'BB') {
          chartKey = 'ISO_BB';
          raise = fq(Rg.getChart(chartKey).raise);
          situation = `림퍼 ${limpers.length}명 — BB에서 레이즈 or 체크`;
        } else {
          chartKey = Rg.tighterKey(pos);
          callChartKey = 'LIMP_BEHIND';
          raise = fq(Rg.getChart(chartKey).raise);
          call = fq(Rg.getChart(callChartKey).call);
          situation = `림퍼 ${limpers.length}명 — 아이솔레이션 레이즈 판단`;
        }
        raiseTo = (3.5 + limpers.length) * bb;
      }
    } else if (nR === 1) {
      const op = game.players[raises[0].pid];
      chartKey = callChartKey = Rg.vsOpenKey(op.posKey, pos);
      const ch = Rg.getChart(chartKey);
      raise = fq(ch.raise); call = fq(ch.call);
      const callers = pre.filter((a) => a.type === 'call' && a.raisesBefore === 1).length;
      if (callers > 0 && pos !== 'BB') call *= 0.75;
      const openTo = raises[0].to;
      const oop = pos === 'SB' || pos === 'BB';
      raiseTo = openTo * (oop ? (op.posKey === 'HU_BTN' ? 3.5 : 4) : 3) + openTo * callers;
      situation = `${op.posLabel} 오픈(${(openTo / bb).toFixed(1)}BB)에 대응${callers ? ` · 콜러 ${callers}명` : ''}`;
    } else if (nR === 2) {
      const opened = raises[0].pid === p.id;
      chartKey = callChartKey = opened ? (LATE(pos) ? 'VS_3BET:late' : 'VS_3BET:early') : 'COLD_3BET';
      const ch = Rg.getChart(chartKey);
      raise = fq(ch.raise); call = fq(ch.call);
      const tb = game.players[raises[1].pid];
      const ip = tb.posKey === 'SB' || tb.posKey === 'BB';
      raiseTo = raises[1].to * (ip ? 2.3 : 2.6);
      situation = opened ? `내 오픈에 ${tb.posLabel}가 3벳` : '오픈 + 3벳 앞 (콜드)';
    } else if (nR === 3) {
      chartKey = callChartKey = raises[1].pid === p.id ? 'VS_4BET' : 'COLD_4BET';
      const ch = Rg.getChart(chartKey);
      raise = fq(ch.raise); call = fq(ch.call);
      raiseTo = L.maxTo;
      situation = raises[1].pid === p.id ? '내 3벳에 4벳 받음' : '4벳 앞 (콜드)';
    } else {
      chartKey = callChartKey = 'VS_5BET';
      const ch = Rg.getChart(chartKey);
      raise = fq(ch.raise); call = fq(ch.call);
      raiseTo = L.maxTo;
      situation = '5벳 이상';
    }

    if (raiseTo >= 0.4 * L.maxTo) raiseTo = L.maxTo;
    raiseTo = Math.round(raiseTo);

    // 큰 금액 / 올인 콜 → 에쿼티 vs 팟 오즈
    let eq = null, potOdds = null;
    const lastRaise = raises[raises.length - 1];
    if (L.toCall > 0 && (L.toCall >= 0.3 * (p.stack) || (lastRaise && lastRaise.allIn))) {
      const dists = opponentDists(game, p);
      eq = Eq.equity(p.cards, game.board, dists.map((d) => d.dist), (opts && opts.iters) || 500);
      potOdds = L.toCall / (game.pot() + L.toCall);
      const allOppAllIn = opps.every((q) => q.allIn);
      if (raise > 0 && L.canRaise && !allOppAllIn) raiseTo = L.maxTo;
      else raise = 0;
      call = eq >= potOdds + 0.01 + profileOf(p).callMargin ? 1 : 0;
      notes.push(`큰 금액 콜: 에쿼티 ${pct(eq)} vs 필요 ${pct(potOdds)} → ${call ? '콜 이득' : '폴드'}`);
    }

    if (!L.canRaise && raise > 0) { call = 1; raise = 0; notes.push('리레이즈 불가 → 콜'); }

    const pRaise = raise;
    const pCall = (1 - raise) * call;
    const pFold = Math.max(0, 1 - pRaise - pCall);
    return {
      street: 'preflop', hand, situation, chartKey, callChartKey, notes, eq, potOdds,
      pRaise, pCall, pFold, raiseTo, L,
    };
  }

  /* ───────── 포스트플랍 ───────── */
  function boardTexture(board) {
    const sc = [0, 0, 0, 0];
    for (const c of board) sc[c & 3]++;
    const maxSuit = Math.max(...sc);
    const ranks = [...new Set(board.map((c) => c >> 2))].sort((a, b) => a - b);
    let connected = 0;
    for (let i = 1; i < ranks.length; i++) if (ranks[i] - ranks[i - 1] <= 2) connected++;
    const paired = ranks.length < board.length;
    const wet = maxSuit >= 2 && board.length === 3 ? true : maxSuit >= 3 || connected >= 2;
    return { wet, paired, monotone: maxSuit >= 3, connected };
  }

  function postflopAdvice(game, p, opts) {
    const prof = profileOf(p);
    const L = game.legal(p);
    const board = game.board;
    const dists = opponentDists(game, p);
    const iters = (opts && opts.iters) || 500;
    const eq = Eq.equity(p.cards, board, dists.map((d) => d.dist), iters);
    const pot = game.pot();
    const nOpp = dists.length;
    const fair = 1 / (nOpp + 1);
    const valueTh = fair + (1 - fair) * 0.3;
    const strongTh = fair + (1 - fair) * 0.55;
    const draw = Eq.drawInfo(p.cards, board);
    const river = board.length === 5;
    const prevStreet = { flop: 'preflop', turn: 'flop', river: 'turn' }[game.street];
    const wasAggr = game.streetAggressor[prevStreet] === p.id;
    const tex = boardTexture(board);
    const notes = [];
    let pBet = 0, pCall = 0, pFold = 0, sizeFrac = 0.5;
    let raiseTo = 0, situation = '';

    if (L.toCall === 0) {
      situation = '체크로 넘어옴 — 벳 or 체크';
      if (eq >= strongTh) { pBet = 0.85; sizeFrac = river ? 0.75 : tex.wet ? 0.75 : 0.66; notes.push('강한 핸드 → 밸류 벳 (가끔 체크로 함정)'); }
      else if (eq >= valueTh) { pBet = 0.6; sizeFrac = tex.wet ? 0.5 : 0.33; notes.push('앞서는 핸드 → 얇은 밸류/보호 벳'); }
      else if (draw.strong && !river) { pBet = 0.5 * prof.bluffScale; sizeFrac = 0.6; notes.push('강한 드로우 → 세미블러프'); }
      else if (wasAggr && nOpp === 1 && board.length === 3) { pBet = (tex.wet ? 0.35 : 0.6) * prof.bluffScale; sizeFrac = 0.33; notes.push('프리플랍 어그레서 → 작은 C벳'); }
      else if (river && wasAggr && eq < 0.2 && nOpp === 1) { pBet = 0.3 * prof.bluffScale; sizeFrac = 0.75; notes.push('리버 블러프 (밸류 대비 일정 비율)'); }
      else if (draw.gutshot && !river && nOpp === 1) { pBet = 0.2 * prof.bluffScale; sizeFrac = 0.5; notes.push('거트샷 — 가끔 블러프'); }
      else notes.push('쇼다운 밸류/약한 핸드 → 체크');
      pBet = Math.min(1, pBet * prof.aggression);
      raiseTo = Math.round(Math.max(L.minTo, pot * sizeFrac));
      if (!L.canRaise) pBet = 0;
      pCall = 1 - pBet; // = 체크
    } else {
      const potOdds = L.toCall / (pot + L.toCall);
      const betRatio = L.toCall / Math.max(1, pot - L.toCall);
      situation = `벳 ${L.toCall.toLocaleString()} 받음 (팟의 ${(betRatio * 100).toFixed(0)}%)`;
      const margin = prof.callMargin;
      if (eq >= strongTh) {
        pBet = L.canRaise ? 0.55 * prof.aggression : 0; pCall = 1 - pBet;
        notes.push('매우 강함 → 레이즈(밸류) 또는 콜');
      } else if (eq >= potOdds + 0.03 + margin) {
        pBet = eq >= valueTh && L.canRaise ? 0.15 * prof.aggression : 0; pCall = 1 - pBet;
        notes.push(`에쿼티 ${pct(eq)} > 필요 ${pct(potOdds)} → 콜 이득`);
      } else if (draw.strong && !river && eq + 0.07 >= potOdds && L.toCall <= 0.3 * p.stack) {
        pBet = L.canRaise && nOpp === 1 ? 0.12 * prof.bluffScale : 0; pCall = 1 - pBet;
        notes.push('드로우 + 임플라이드 오즈 → 콜');
      } else if (potOdds <= 0.25 && eq >= potOdds * 0.85) {
        pCall = 0.6; notes.push('작은 벳 — MDF 고려해 일부 방어');
      } else {
        notes.push(`에쿼티 ${pct(eq)} < 필요 ${pct(potOdds)} → 폴드`);
      }
      pBet = Math.min(1, pBet);
      pCall = Math.min(1 - pBet, pCall);
      pFold = 1 - pBet - pCall;
      raiseTo = Math.round(game.currentBet * (nOpp === 1 ? 3 : 3.5));
      raiseTo = Math.max(L.minTo, raiseTo);
    }
    // 스택 대비 커미트되면 올인
    if (raiseTo >= 0.65 * L.maxTo) raiseTo = L.maxTo;
    raiseTo = Math.min(raiseTo, L.maxTo);
    return {
      street: game.street, situation, notes, eq, potOdds: L.toCall > 0 ? L.toCall / (pot + L.toCall) : null,
      pRaise: pBet, pCall, pFold, raiseTo, L, draw, texture: tex, dists, valueTh, strongTh,
    };
  }

  function advise(game, p, opts) {
    return game.street === 'preflop' ? preflopAdvice(game, p, opts) : postflopAdvice(game, p, opts);
  }

  /* 조언 → 실제 액션 하나 샘플링 */
  function decide(game, p, opts) {
    const adv = advise(game, p, opts);
    const prof = profileOf(p);
    const L = adv.L;
    let pR = adv.pRaise, pC = adv.pCall;
    if (prof.noise > 0 && rnd() < prof.noise) { pR = 1 / 3; pC = 1 / 3; }
    const r = rnd();
    let type, amount;
    if (r < pR && L.canRaise) { type = 'raise'; amount = adv.raiseTo; }
    else if (r < pR + pC || L.toCall === 0) { type = L.toCall > 0 ? 'call' : 'check'; }
    else type = 'fold';
    if (type === 'raise') {
      amount = Math.max(L.minTo, Math.min(L.maxTo, amount));
      if (amount === L.maxTo) type = 'allin';
    }
    return { type, amount, adv };
  }

  H.Strategy = { PROFILES, advise, decide, estimateRange, opponentDists, boardTexture };
})(typeof window !== 'undefined' ? window : globalThis);
