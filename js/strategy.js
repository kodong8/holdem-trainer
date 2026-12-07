/* 봇 전략 (+ 사람 힌트에도 같은 로직 사용)
 *
 * 프리플랍: ranges.js 의 GTO 근사 차트를 그대로 따름 (혼합 빈도 포함).
 *           올인/큰 금액 콜은 상대 추정 레인지 대비 에쿼티 ≥ 팟 오즈로 판단.
 * 포스트플랍: 실시간 솔버는 불가능하므로 "상대 추정 레인지 대비 몬테카를로 에쿼티 +
 *           팟 오즈 + MDF(최소 방어 빈도) + 밸류/블러프 비율" 기반 휴리스틱.
 *
 * 성향(profile) — 두 축(타이트↔루즈, 패시브↔어그레시브) + 무작위성
 *   rangeScale : 프리플랍 참여 레인지 폭 배율 (1=차트, <1 타이트, >1 루즈)
 *   blur       : 레인지 경계 흐림. 핸드 강도 순위 기준으로 경계에서 멀어질수록 확률이 부드럽게 감소
 *   raiseBias  : 참여할 때 레이즈 비중 배율 (<1 이면 콜/림프 위주)
 *   aggression : 포스트플랍 벳/레이즈 빈도 배수
 *   bluffScale : 블러프 빈도 배수
 *   callMargin : 콜에 필요한 에쿼티 여유 (+ 엄격, - 느슨)
 *   noise      : 엉뚱한 액션(무작위) 확률
 *   sizeJitter : 베팅 크기 흔들림 (0.5 = ±50%)
 */
(function (root) {
  'use strict';
  const H = root.Holdem;
  const Rg = H.Ranges, Eq = H.Equity;
  const rnd = () => H.Cards.random();

  const PROFILES = {
    gto: {
      id: 'gto', short: 'GTO', name: 'GTO (정석)', desc: '차트대로 플레이하는 기준 상대',
      exploit: '정석 상대 — 차트와 팟 오즈대로 플레이',
      rangeScale: 1, blur: 0, raiseBias: 1, aggression: 1, bluffScale: 1, callMargin: 0, noise: 0, sizeJitter: 0,
    },
    nit: {
      id: 'nit', short: '보수', name: '보수적 (Nit)', desc: '좁은 레인지, 레이즈·블러프 적음, 콜 엄격',
      exploit: '타이트 — 이 상대의 베팅·레이즈는 강하게 읽고, 내 블러프는 잘 통함',
      rangeScale: 0.65, blur: 0.05, raiseBias: 0.85, aggression: 0.75, bluffScale: 0.4, callMargin: 0.05, noise: 0, sizeJitter: 0,
    },
    lag: {
      id: 'lag', short: '공격', name: '공격적 (LAG)', desc: '넓은 레인지, 레이즈·블러프 많음',
      exploit: '공격적 — 블러프가 많으니 중간 핸드로 더 자주 콜, 강한 핸드는 체크로 함정',
      rangeScale: 1.3, blur: 0.05, raiseBias: 1.6, aggression: 1.5, bluffScale: 1.8, callMargin: -0.02, noise: 0, sizeJitter: 0.15,
    },
    station: {
      id: 'station', short: '콜링', name: '콜링 스테이션', desc: '아주 넓게 콜, 레이즈·블러프 거의 안 함',
      exploit: '콜이 많음 — 블러프 금지, 밸류 베팅을 크게. 이 상대의 레이즈는 매우 강함',
      rangeScale: 1.6, blur: 0.15, raiseBias: 0.4, aggression: 0.45, bluffScale: 0.3, callMargin: -0.1, noise: 0.02, sizeJitter: 0.1,
    },
    random: {
      id: 'random', short: '랜덤', name: '랜덤 (피쉬)', desc: '레인지 경계가 흐리고 가끔 엉뚱한 플레이',
      exploit: '예측 불가 — 레인지가 넓으니 블러프보다 밸류 위주로 단순하게',
      rangeScale: 1.2, blur: 0.3, raiseBias: 1, aggression: 1, bluffScale: 1.2, callMargin: -0.04, noise: 0.05, sizeJitter: 0.5,
    },
  };
  // 사람은 항상 GTO 기준으로 힌트/추정
  const profileOf = (p) => (p.isHuman ? PROFILES.gto : PROFILES[p.profile] || PROFILES.gto);
  const isNeutral = (pr) => pr.rangeScale === 1 && !pr.blur && pr.raiseBias === 1;

  /* 169개 스타팅 핸드 강도 순위 (랜덤 1명 상대 에쿼티 기준, 최초 1회 계산)
   * topPct = 이 핸드까지 포함했을 때 전체 콤보 중 상위 몇 % 인지 */
  let HAND_RANK = null;
  function handRank() {
    if (HAND_RANK) return HAND_RANK;
    const list = Rg.ALL_LABELS.map((lab) => {
      const [a, b] = Rg.combosOf(lab)[0];
      return { lab, eq: Eq.equity([a, b], [], [null], 400), n: Rg.combosOf(lab).length };
    });
    list.sort((x, y) => y.eq - x.eq);
    let cum = 0;
    HAND_RANK = {};
    list.forEach((h, i) => { cum += h.n; HAND_RANK[h.lab] = { rank: i + 1, topPct: (cum / 1326) * 100, eq: h.eq }; });
    return HAND_RANK;
  }

  // 차트(레이즈맵+콜맵)의 참여 비율 % — 레인지 경계 위치
  const playPctCache = new Map();
  function playPct(rMap, cMap, key) {
    if (key && playPctCache.has(key)) return playPctCache.get(key);
    const labs = new Set([...rMap.keys(), ...cMap.keys()]);
    let s = 0;
    for (const lab of labs) {
      const r = rMap.get(lab) || 0, c = cMap.get(lab) || 0;
      s += Rg.combosOf(lab).length * (r + (1 - r) * c);
    }
    const v = (s / 1326) * 100;
    if (key) playPctCache.set(key, v);
    return v;
  }

  /* 성향 적용: 차트상 (레이즈 r, 콜 c) → 성향 반영 (r', c')
   * 1) 참여 확률 play = r + (1-r)c 를 핸드 순위 기준 경계 P → P×rangeScale 로 이동,
   *    경계는 시그모이드로 흐림(blur). 루즈면 max(차트, 곡선), 타이트면 min(차트, 곡선)
   * 2) 참여할 때 레이즈 비중을 raiseBias 로 조정 (나머지는 콜/림프) */
  function profileFreq(prof, hand, r, c, P, hasCall) {
    if (isNeutral(prof) || !(P > 0.01)) return { r, c };
    const play0 = r + (1 - r) * c;
    const x = handRank()[hand].topPct;
    const P1 = Math.min(100, P * prof.rangeScale);
    const s = Math.max(0.6, prof.blur * Math.max(P1, 8));
    const g = 1 / (1 + Math.exp((x - P1) / s));
    const play1 = prof.rangeScale >= 1 ? Math.max(play0, g) : Math.min(play0, g);
    const share0 = play0 > 0 ? r / play0 : (hasCall ? 0 : 1);
    let share1 = share0 * prof.raiseBias + (prof.raiseBias > 1 ? (prof.raiseBias - 1) * 0.2 : 0);
    share1 = Math.max(0, Math.min(1, share1));
    const r1 = play1 * share1;
    const c1 = r1 >= 1 ? 0 : (play1 - r1) / (1 - r1);
    return { r: r1, c: Math.max(0, Math.min(1, c1)) };
  }

  // 차트 전체에 성향을 적용한 레인지맵 (상대 레인지 추정용)
  function profileRange(prof, ch, which) {
    const P = playPct(ch.raise, ch.call, ch.key);
    const hasCall = ch.call.size > 0;
    const map = new Map();
    for (const lab of Rg.ALL_LABELS) {
      const { r, c } = profileFreq(prof, lab, ch.raise.get(lab) || 0, ch.call.get(lab) || 0, P, hasCall);
      const v = which === 'raise' ? r : (1 - r) * c;
      if (v > 0.001) map.set(lab, v);
    }
    return map;
  }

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
    const prof = profileOf(q);
    let map;
    if (!isNeutral(prof)) map = profileRange(prof, ch, which);
    else if (which === 'raise') map = ch.raise;
    if (map && Rg.rangePct(map) >= 2) {
      // 성향 반영됨
    } else if (which === 'raise') map = ch.raise;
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
    return { map, desc: `${ch.title} · ${which === 'raise' ? '레이즈' : '콜'}${prof.id !== 'gto' ? ` (${prof.name} 보정)` : ''}`, pct: p, key, profile: prof };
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
      dist = Eq.narrow(dist, game.board, kinds, profileOf(q));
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

    // 성향 반영 (GTO 는 차트 그대로)
    const prof = profileOf(p);
    if (chartKey && !isNeutral(prof)) {
      const rMap = Rg.getChart(chartKey).raise;
      const cMap = callChartKey ? Rg.getChart(callChartKey).call : new Map();
      const P = playPct(rMap, cMap, chartKey + '|' + (callChartKey || ''));
      const before = { raise, call };
      ({ r: raise, c: call } = profileFreq(prof, hand, raise, call, P, cMap.size > 0));
      if (Math.abs(before.raise - raise) + Math.abs(before.call - call) > 0.05) notes.push(`${prof.name} 성향 반영`);
    }
    if (prof.sizeJitter && raiseTo < L.maxTo) raiseTo *= 1 + (rnd() * 2 - 1) * prof.sizeJitter * 0.5;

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
      } else if (eq >= potOdds * (potOdds <= 0.25 ? 0.8 : 0.7) - margin) {
        // MDF(최소 방어 빈도): 경계선 핸드는 일부 콜해서 블러프에 착취당하지 않게
        pCall = potOdds <= 0.25 ? 0.65 : 0.45; notes.push('경계선 — MDF 고려해 일부 방어 (블러프 대비)');
      } else {
        notes.push(`에쿼티 ${pct(eq)} < 필요 ${pct(potOdds)} → 폴드`);
      }
      pBet = Math.min(1, pBet);
      pCall = Math.min(1 - pBet, pCall);
      pFold = 1 - pBet - pCall;
      raiseTo = Math.round(game.currentBet * (nOpp === 1 ? 3 : 3.5));
      raiseTo = Math.max(L.minTo, raiseTo);
    }
    // 베팅 크기 흔들기 (성향)
    if (prof.sizeJitter) raiseTo = Math.max(L.minTo, Math.round(raiseTo * (1 + (rnd() * 2 - 1) * prof.sizeJitter)));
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
    const pR = adv.pRaise, pC = adv.pCall;
    let type, amount;
    if (prof.noise > 0 && rnd() < prof.noise) {
      // 엉뚱한 액션: 가능한 액션 중 무작위, 크기도 무작위
      const choices = [L.toCall > 0 ? 'call' : 'check'];
      if (L.toCall > 0) choices.push('fold');
      if (L.canRaise) choices.push('raise');
      type = choices[Math.floor(rnd() * choices.length)];
      if (type === 'raise') {
        const hi = Math.min(L.maxTo, Math.max(L.minTo, game.currentBet + game.pot()));
        amount = Math.round(L.minTo + rnd() * (hi - L.minTo));
      }
      adv.noisy = true;
    } else {
      const r = rnd();
      if (r < pR && L.canRaise) { type = 'raise'; amount = adv.raiseTo; }
      else if (r < pR + pC || L.toCall === 0) { type = L.toCall > 0 ? 'call' : 'check'; }
      else type = 'fold';
    }
    if (type === 'raise') {
      amount = Math.max(L.minTo, Math.min(L.maxTo, amount));
      if (amount === L.maxTo) type = 'allin';
    }
    return { type, amount, adv };
  }

  H.Strategy = { PROFILES, advise, decide, estimateRange, opponentDists, boardTexture, handRank, profileOf, profileFreq };
})(typeof window !== 'undefined' ? window : globalThis);
