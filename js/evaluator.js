/* 5~7장 핸드 평가기
 * evaluate(cards) → 숫자 점수 (클수록 강함). 같은 점수 = 무승부
 * 점수 = category * 16^5 + 킥커들 (각 4비트)
 */
(function (root) {
  'use strict';
  const H = root.Holdem;
  const RANKS = H.Cards.RANKS;

  const CAT_NAMES = ['하이카드', '원페어', '투페어', '트리플', '스트레이트', '플러시', '풀하우스', '포카드', '스트레이트 플러시'];
  const B5 = 1048576; // 16^5

  // 랭크 비트마스크에서 스트레이트 최고 랭크 (없으면 -1). A-2-3-4-5 휠 = 3('5')
  function straightHigh(mask) {
    for (let h = 12; h >= 4; h--) if (((mask >> (h - 4)) & 31) === 31) return h;
    if ((mask & 0x100f) === 0x100f) return 3;
    return -1;
  }

  function pack(cat, ks) {
    let s = cat;
    for (let i = 0; i < 5; i++) s = s * 16 + (ks[i] || 0);
    return s;
  }

  const counts = new Int8Array(13);
  function evaluate(cards) {
    counts.fill(0);
    const sc = [0, 0, 0, 0];
    const sm = [0, 0, 0, 0];
    let mask = 0;
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const r = c >> 2, s = c & 3;
      counts[r]++; sc[s]++; sm[s] |= 1 << r; mask |= 1 << r;
    }
    let flushSuit = -1;
    for (let s = 0; s < 4; s++) if (sc[s] >= 5) flushSuit = s;
    if (flushSuit >= 0) {
      const sh = straightHigh(sm[flushSuit]);
      if (sh >= 0) return pack(8, [sh]);
    }
    let quad = -1;
    const trips = [], pairs = [];
    for (let r = 12; r >= 0; r--) {
      if (counts[r] === 4) quad = r;
      else if (counts[r] === 3) trips.push(r);
      else if (counts[r] === 2) pairs.push(r);
    }
    const kick = (excl, n) => {
      const ks = [];
      for (let r = 12; r >= 0 && ks.length < n; r--) if (counts[r] && excl.indexOf(r) < 0) ks.push(r);
      return ks;
    };
    if (quad >= 0) return pack(7, [quad, ...kick([quad], 1)]);
    if (trips.length && (trips.length > 1 || pairs.length)) {
      const t = trips[0];
      const p = Math.max(trips.length > 1 ? trips[1] : -1, pairs.length ? pairs[0] : -1);
      return pack(6, [t, p]);
    }
    if (flushSuit >= 0) {
      const ks = [];
      for (let r = 12; r >= 0 && ks.length < 5; r--) if ((sm[flushSuit] >> r) & 1) ks.push(r);
      return pack(5, ks);
    }
    const st = straightHigh(mask);
    if (st >= 0) return pack(4, [st]);
    if (trips.length) return pack(3, [trips[0], ...kick([trips[0]], 2)]);
    if (pairs.length >= 2) return pack(2, [pairs[0], pairs[1], ...kick([pairs[0], pairs[1]], 1)]);
    if (pairs.length === 1) return pack(1, [pairs[0], ...kick([pairs[0]], 3)]);
    return pack(0, kick([], 5));
  }

  const category = (score) => Math.floor(score / B5);
  const digit = (score, i) => Math.floor(score / Math.pow(16, 4 - i)) % 16;

  function describe(score) {
    const cat = category(score);
    const d = (i) => RANKS[digit(score, i)];
    switch (cat) {
      case 0: return `하이카드 ${d(0)}`;
      case 1: return `원페어 ${d(0)}`;
      case 2: return `투페어 ${d(0)}·${d(1)}`;
      case 3: return `트리플 ${d(0)}`;
      case 4: return `스트레이트 ${d(0)} 하이`;
      case 5: return `플러시 ${d(0)} 하이`;
      case 6: return `풀하우스 ${d(0)} / ${d(1)}`;
      case 7: return `포카드 ${d(0)}`;
      case 8: return digit(score, 0) === 12 ? '로열 플러시' : `스트레이트 플러시 ${d(0)} 하이`;
    }
    return '';
  }

  // 쇼다운 하이라이트용: 실제 베스트 5장
  function bestFive(cards) {
    let best = -1, bestSet = null;
    const n = cards.length;
    if (n <= 5) return { score: evaluate(cards), cards: cards.slice() };
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++)
      for (let d = c + 1; d < n; d++) for (let e = d + 1; e < n; e++) {
        const set = [cards[a], cards[b], cards[c], cards[d], cards[e]];
        const s = evaluate(set);
        if (s > best) { best = s; bestSet = set; }
      }
    return { score: best, cards: bestSet };
  }

  H.Evaluator = { evaluate, category, digit, describe, bestFive, straightHigh, CAT_NAMES };
})(typeof window !== 'undefined' ? window : globalThis);
