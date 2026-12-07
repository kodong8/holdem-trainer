/* 초보자 가이드: 지금 상황을 쉬운 말로 풀어서 보여줌
 * analyze(game, player) → { headline, rec, sections[], chartKey, hand }
 */
(function (root) {
  'use strict';
  const H = root.Holdem;
  const Ev = H.Evaluator, Rg = H.Ranges, Eq = H.Equity, St = H.Strategy;
  const pct = (x, d = 0) => (x * 100).toFixed(d) + '%';

  /* 169개 스타팅 핸드 순위 (랜덤 1명 상대 에쿼티 기준, 최초 1회 계산) */
  let handRank = null;
  function computeHandRank() {
    if (handRank) return handRank;
    const list = [];
    for (const lab of Rg.ALL_LABELS) {
      const [a, b] = Rg.combosOf(lab)[0];
      list.push({ lab, eq: Eq.equity([a, b], [], [null], 400), n: Rg.combosOf(lab).length });
    }
    list.sort((x, y) => y.eq - x.eq);
    let cum = 0;
    handRank = {};
    list.forEach((h, i) => { cum += h.n; handRank[h.lab] = { rank: i + 1, topPct: (cum / 1326) * 100, eq: h.eq }; });
    return handRank;
  }

  const POS_TIPS = {
    BTN: '버튼 — 포스트플랍에서 항상 마지막에 행동. 가장 유리한 자리라 가장 넓게 플레이',
    SB: '스몰 블라인드 — 포스트플랍에서 가장 먼저 행동(불리). 레이즈 아니면 폴드가 기본',
    BB: '빅 블라인드 — 이미 1BB를 냈으니 싸게 디펜스 가능. 오픈 상대로 넓게 콜',
    'BTN/SB': '헤즈업 버튼 — 프리플랍 먼저, 포스트플랍은 마지막. 매우 넓게 오픈',
    UTG: '언더 더 건 — 프리플랍 가장 먼저 행동. 뒤에 사람이 많으니 강한 핸드만',
    LJ: '로잭 — 아직 뒤에 여러 명. 타이트하게',
    HJ: '하이잭 — 중간 포지션. 조금씩 넓어짐',
    CO: '컷오프 — 버튼 바로 앞. 상당히 넓게 오픈 가능',
  };
  const posTip = (label) => POS_TIPS[label] || (label.startsWith('UTG') ? '얼리 포지션 — 뒤에 사람이 많아 타이트하게' : '');

  const ACTION_KO = (adv) => {
    const L = adv.L;
    const raise = L.isBet ? '벳' : '레이즈';
    return {
      raise: adv.raiseTo >= L.maxTo ? '올인' : `${raise} ${adv.raiseTo.toLocaleString()}`,
      call: L.toCall > 0 ? `콜 ${L.toCall.toLocaleString()}` : '체크',
      fold: L.toCall > 0 ? '폴드' : '체크',
    };
  };

  function outsInfo(hole, board) {
    const d = Eq.drawInfo(hole, board);
    let outs = 0;
    const parts = [];
    if (d.flushDraw) { outs += 9; parts.push('플러시 드로우(9아웃)'); }
    if (d.oesd) { outs += d.flushDraw ? 6 : 8; parts.push('양방 스트레이트 드로우(8아웃)'); }
    else if (d.gutshot) { outs += d.flushDraw ? 3 : 4; parts.push('거트샷(4아웃)'); }
    const unseen = 52 - 2 - board.length;
    let next = 0, byRiver = 0;
    if (outs && board.length < 5) {
      next = outs / unseen;
      byRiver = board.length === 3 ? 1 - ((unseen - outs) / unseen) * ((unseen - 1 - outs) / (unseen - 1)) : next;
    }
    return { outs, parts, next, byRiver, draw: d };
  }

  function analyze(game, p, opts) {
    opts = opts || {};
    const iters = opts.iters || 500;
    const adv = opts.advice || St.advise(game, p, { iters });
    const L = adv.L;
    const hand = Rg.handClass(p.cards[0], p.cards[1]);
    const ranks = computeHandRank();
    const hr = ranks[hand];
    const board = game.board;
    const pot = game.pot();
    const sections = [];
    const opps = game.livePlayers().filter((q) => q.id !== p.id);

    // ── 1. 내 핸드 ──
    const handItems = [];
    handItems.push({ label: '스타팅 핸드', value: `${hand}  (169개 중 ${hr.rank}위 · 상위 ${hr.topPct.toFixed(0)}%)`, tip: hand.length === 2 ? '포켓 페어' : hand[2] === 's' ? '수딧(같은 무늬) — 플러시 가능성으로 오프수트보다 약 3~4% 강함' : '오프수트(다른 무늬)' });
    if (board.length >= 3) {
      const sc = Ev.evaluate(p.cards.concat(board));
      handItems.push({ label: '현재 족보', value: Ev.describe(sc), tip: Ev.category(sc) <= Ev.category(Ev.evaluate(board)) ? '보드에 있는 족보 — 내 카드가 기여하지 않음 (상대도 같이 가짐)' : '' });
      const oi = outsInfo(p.cards, board);
      if (oi.outs) {
        handItems.push({
          label: '드로우', value: oi.parts.join(' + ') + (oi.parts.length > 1 ? ` ≈ ${oi.outs}아웃` : ''),
          tip: `다음 카드에 완성 ${pct(oi.next)}${board.length === 3 ? ` · 리버까지 ${pct(oi.byRiver)}` : ''}  (어림법: 아웃×2% / 아웃×4%)`,
        });
      }
      const tex = St.boardTexture(board);
      handItems.push({ label: '보드 텍스처', value: [tex.monotone ? '모노톤(같은 무늬 3+)' : tex.wet ? '웻(드로우 많음)' : '드라이(드로우 적음)', tex.paired ? '페어 보드' : ''].filter(Boolean).join(' · '), tip: tex.wet ? '드로우가 많아 강한 핸드는 크게 베팅해 보호' : '드로우가 적어 작은 베팅으로도 충분' });
    }
    sections.push({ title: '내 핸드', items: handItems });

    // ── 2. 승률 ──
    const eqItems = [];
    const nOpp = opps.length;
    const eqRandom = Eq.equity(p.cards, board, opps.map(() => null), Math.min(iters, 400));
    eqItems.push({ label: `vs 랜덤 핸드 ${nOpp}명`, value: pct(eqRandom, 1), bar: eqRandom, tip: '상대가 아무 카드나 들고 있다고 가정한 승률' });
    let eqRange = adv.eq;
    if (eqRange == null) {
      const dists = adv.dists || St.opponentDists(game, p);
      eqRange = Eq.equity(p.cards, board, dists.map((d) => d.dist), iters);
    }
    const vsN = (adv.dists || St.opponentDists(game, p)).length;
    eqItems.push({ label: `vs 상대 추정 레인지${game.street === 'preflop' ? ` (액션한 ${vsN}명)` : ''}`, value: pct(eqRange, 1), bar: eqRange, tip: '상대의 지금까지 액션으로 좁힌 레인지 대비 승률 — 이게 더 현실적' });
    eqItems.push({ label: `공평 몫 (${nOpp + 1}명)`, value: pct(1 / (nOpp + 1), 1), tip: '이보다 높으면 평균보다 앞서 있음' });
    sections.push({ title: '승률 (에쿼티)', items: eqItems });

    // ── 3. 팟 오즈 ──
    const potItems = [];
    potItems.push({ label: '팟', value: `${pot.toLocaleString()} (${(pot / game.bb).toFixed(1)}BB)` });
    if (L.toCall > 0) {
      const po = L.toCall / (pot + L.toCall);
      potItems.push({ label: '콜 금액', value: `${L.toCall.toLocaleString()} (${(L.toCall / game.bb).toFixed(1)}BB)` });
      potItems.push({ label: '필요 승률 (팟 오즈)', value: pct(po, 1), bar: po, tip: `콜 ÷ (팟 + 콜) = ${L.toCall.toLocaleString()} ÷ ${(pot + L.toCall).toLocaleString()}. 내 승률이 이보다 높으면 장기적으로 콜 이득` });
      const diff = eqRange - po;
      potItems.push({ label: '판정', value: diff > 0.03 ? `✅ 승률이 ${pct(diff, 0)} 더 높음 → 콜 이상` : diff > -0.03 ? '⚖️ 거의 본전 — 상황(포지션·임플라이드)에 따라' : `❌ 승률이 ${pct(-diff, 0)} 부족 → 폴드 쪽`, tone: diff > 0.03 ? 'good' : diff > -0.03 ? 'warn' : 'bad' });
    } else {
      potItems.push({ label: '콜 금액', value: '없음 (체크 가능)', tip: '체크는 공짜 — 폴드할 이유가 없음' });
    }
    const spr = Math.min(p.stack, Math.max(0, ...opps.map((q) => q.stack))) / Math.max(1, pot);
    if (board.length >= 3) potItems.push({ label: 'SPR (스택/팟)', value: spr.toFixed(1), tip: spr < 2 ? '낮음 — 탑페어 이상이면 올인까지 가도 됨' : spr > 8 ? '높음 — 원페어로 큰 팟을 만들면 위험' : '중간' });
    sections.push({ title: '팟 & 오즈', items: potItems });

    // ── 4. 상대 레인지 ──
    const oppItems = [];
    const dists = adv.dists || null;
    for (const q of opps) {
      if (game.street === 'preflop' && !game.actions.some((a) => a.pid === q.id && a.type !== 'post')) {
        oppItems.push({ label: `${q.name} (${q.posLabel})`, value: '아직 액션 전', tip: '내 뒤에서 행동 — 대부분 폴드하지만 강한 핸드면 레이즈할 수 있음' });
        continue;
      }
      const est = St.estimateRange(game, q);
      const kinds = dists ? (dists.find((d) => d.player.id === q.id) || {}).kinds || [] : [];
      const kindKo = kinds.map((k) => ({ aggr: '벳/레이즈', call: '콜', check: '체크' }[k]));
      oppItems.push({
        label: `${q.name} (${q.posLabel})`,
        value: `약 ${est.pct.toFixed(0)}% 레인지`,
        tip: est.desc + (kindKo.length ? ` → 이후 ${kindKo.join(', ')} (베팅할수록 강한 핸드 쪽으로 좁혀짐)` : ''),
        chartKey: est.key,
      });
    }
    sections.push({ title: '상대 추정 레인지', items: oppItems });

    // ── 5. 포지션 ──
    sections.push({ title: '내 포지션', items: [{ label: p.posLabel, value: '', tip: posTip(p.posLabel) }] });

    // ── 추천 ──
    const labels = ACTION_KO(adv);
    const opts3 = [];
    if (adv.pRaise > 0.001) opts3.push({ key: 'raise', label: labels.raise, p: adv.pRaise });
    if (L.toCall > 0) {
      if (adv.pCall > 0.001) opts3.push({ key: 'call', label: labels.call, p: adv.pCall });
      if (adv.pFold > 0.001) opts3.push({ key: 'fold', label: '폴드', p: adv.pFold });
    } else {
      const pc = adv.pCall + adv.pFold;
      if (pc > 0.001) opts3.push({ key: 'call', label: '체크', p: pc });
    }
    opts3.sort((a, b) => b.p - a.p);
    const top = opts3[0];
    const why = [adv.situation].concat(adv.notes || []).filter(Boolean);
    if (game.street === 'preflop' && adv.chartKey) {
      const ch = Rg.getChart(adv.chartKey);
      const inR = ch.raise.get(hand) || 0, inC = ch.call.get(hand) || 0;
      why.push(`차트: ${ch.title} — ${hand} 는 ${inR ? `레이즈 ${pct(inR)}` : ''}${inR && inC ? ' / ' : ''}${inC ? `콜 ${pct(inC)}` : ''}${!inR && !inC ? '레인지 밖' : ''}`);
    }
    const headline = top ? `추천: ${top.label}${top.p < 0.99 ? ` (${pct(top.p)})` : ''}` : '추천 없음';

    return { headline, rec: opts3, why, sections, chartKey: adv.chartKey || null, hand, adv, eqRange, eqRandom };
  }

  H.Guide = { analyze, computeHandRank, posTip };
})(typeof window !== 'undefined' ? window : globalThis);
