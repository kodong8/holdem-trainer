/* 몬테카를로 에쿼티 계산 + 레인지 가중 분포 + 드로우 판별 */
(function (root) {
  'use strict';
  const H = root.Holdem;
  const Ev = H.Evaluator;
  const Rg = H.Ranges;
  const rnd = () => H.Cards.random();

  // 레인지 Map → 데드카드 제외한 가중 콤보 분포
  function buildDist(map, dead) {
    const a = [], b = [], w = [];
    for (const [lab, f] of map) {
      if (f <= 0) continue;
      for (const [x, y] of Rg.combosOf(lab)) {
        if (dead[x] || dead[y]) continue;
        a.push(x); b.push(y); w.push(f);
      }
    }
    return finalize({ a, b, w });
  }
  function finalize(d) {
    const cum = new Float64Array(d.w.length);
    let t = 0;
    for (let i = 0; i < d.w.length; i++) { t += d.w[i]; cum[i] = t; }
    d.cum = cum; d.total = t;
    return d;
  }
  function sample(d, used) {
    if (!d.total) return -1;
    for (let tries = 0; tries < 40; tries++) {
      const x = rnd() * d.total;
      let lo = 0, hi = d.cum.length - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (d.cum[m] < x) lo = m + 1; else hi = m; }
      if (!used[d.a[lo]] && !used[d.b[lo]] && d.w[lo] > 0) return lo;
    }
    for (let i = 0; i < d.a.length; i++) if (d.w[i] > 0 && !used[d.a[i]] && !used[d.b[i]]) return i;
    return -1;
  }

  /* hero: [c1,c2], board: 0~5장, dists: 상대별 분포 (null = 랜덤 핸드) */
  function equity(hero, board, dists, iters) {
    iters = iters || 500;
    const dead = new Uint8Array(52);
    dead[hero[0]] = 1; dead[hero[1]] = 1;
    for (const c of board) dead[c] = 1;
    const used = new Uint8Array(52);
    const opp = [];
    let win = 0, n = 0;
    const hand7 = new Array(7);
    for (let it = 0; it < iters; it++) {
      used.set(dead);
      let ok = true;
      opp.length = 0;
      for (const d of dists) {
        if (!d) {
          let x, y;
          do { x = (rnd() * 52) | 0; } while (used[x]); used[x] = 1;
          do { y = (rnd() * 52) | 0; } while (used[y]); used[y] = 1;
          opp.push(x, y);
        } else {
          const i = sample(d, used);
          if (i < 0) { ok = false; break; }
          used[d.a[i]] = 1; used[d.b[i]] = 1;
          opp.push(d.a[i], d.b[i]);
        }
      }
      if (!ok) continue;
      let k = 0;
      for (; k < board.length; k++) hand7[k + 2] = board[k];
      for (; k < 5; k++) {
        let c;
        do { c = (rnd() * 52) | 0; } while (used[c]);
        used[c] = 1; hand7[k + 2] = c;
      }
      hand7[0] = hero[0]; hand7[1] = hero[1];
      const hs = Ev.evaluate(hand7);
      let best = -1, ties = 0;
      for (let j = 0; j < opp.length; j += 2) {
        hand7[0] = opp[j]; hand7[1] = opp[j + 1];
        const s = Ev.evaluate(hand7);
        if (s > best) { best = s; ties = 1; } else if (s === best) ties++;
      }
      if (hs > best) win += 1;
      else if (hs === best) win += 1 / (ties + 1);
      n++;
    }
    return n ? win / n : 0.5;
  }

  /* 드로우 판별 (플랍·턴에서만 의미) */
  function drawInfo(hole, board) {
    const res = { flushDraw: false, oesd: false, gutshot: false, strong: false, any: false };
    if (board.length < 3 || board.length >= 5) return res;
    const all = hole.concat(board);
    const sc = [0, 0, 0, 0];
    for (const c of all) sc[c & 3]++;
    for (let s = 0; s < 4; s++) {
      if (sc[s] === 4 && ((hole[0] & 3) === s || (hole[1] & 3) === s)) res.flushDraw = true;
    }
    let mask = 0, bmask = 0;
    for (const c of all) mask |= 1 << (c >> 2);
    for (const c of board) bmask |= 1 << (c >> 2);
    if (Ev.straightHigh(mask) < 0) {
      let outs = 0;
      for (let r = 0; r < 13; r++) {
        if ((mask >> r) & 1) continue;
        if (Ev.straightHigh(mask | (1 << r)) >= 0 && Ev.straightHigh(bmask | (1 << r)) < 0) outs++;
      }
      res.oesd = outs >= 2;
      res.gutshot = outs === 1;
    }
    res.strong = res.flushDraw || res.oesd;
    res.any = res.strong || res.gutshot;
    return res;
  }

  /* 보드 위에서 콤보의 강도 분류: strong / good / medium / draw / air */
  function classifier(board) {
    const boardCat = board.length >= 1 ? Ev.category(Ev.evaluate(board)) : 0;
    let topBoard = 0;
    for (const c of board) topBoard = Math.max(topBoard, c >> 2);
    const tmp = [0, 0].concat(board);
    return function (a, b) {
      tmp[0] = a; tmp[1] = b;
      const s = Ev.evaluate(tmp);
      const cat = Ev.category(s);
      if (cat > boardCat) {
        if (cat >= 3) return 'strong';
        if (cat === 2) return boardCat === 0 ? 'strong' : 'good';
        return Ev.digit(s, 0) >= topBoard ? 'good' : 'medium';
      }
      const d = drawInfo([a, b], board);
      if (d.strong) return 'draw';
      return 'air';
    };
  }

  // 상대의 포스트플랍 액션별 핸드 강도 가중치 (베팅할수록 강한 쪽으로 레인지가 좁아짐)
  const ACTION_MULT = {
    aggr: { strong: 1, good: 0.8, medium: 0.45, draw: 0.7, air: 0.35 },
    call: { strong: 0.7, good: 1, medium: 0.75, draw: 0.8, air: 0.15 },
    check: { strong: 0.5, good: 0.8, medium: 1, draw: 0.85, air: 1 },
  };
  // 성향별 보정: 블러프 많은 상대는 베팅 레인지에 약한 핸드가 더 많고, 콜 많은 상대는 콜 레인지가 넓음
  function multFor(kind, c, prof) {
    let m = ACTION_MULT[kind][c];
    if (!prof) return m;
    if (kind === 'aggr' && (c === 'air' || c === 'draw' || c === 'medium')) m *= prof.bluffScale;
    if (kind === 'call' && (c === 'air' || c === 'medium' || c === 'draw')) m *= 1 - prof.callMargin * 8;
    if (kind === 'call' && c === 'strong') m /= Math.max(0.3, prof.aggression);   // 패시브 상대는 강한 핸드도 콜
    if (kind === 'check' && c === 'strong') m /= Math.max(0.3, prof.aggression);
    return Math.max(0.01, Math.min(1, m));
  }
  function narrow(dist, board, actionKinds, prof) {
    if (!actionKinds.length || board.length < 3) return dist;
    const cls = classifier(board);
    const kinds = actionKinds.slice(-4);
    const w = dist.w.slice();
    for (let i = 0; i < w.length; i++) {
      const c = cls(dist.a[i], dist.b[i]);
      let m = 1;
      for (const k of kinds) m *= multFor(k, c, prof);
      w[i] *= m;
    }
    const nd = finalize({ a: dist.a, b: dist.b, w });
    return nd.total > 0.5 ? nd : dist;
  }

  H.Equity = { buildDist, equity, drawInfo, classifier, narrow };
})(typeof window !== 'undefined' ? window : globalThis);
