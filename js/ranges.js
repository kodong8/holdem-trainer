/* 레인지 표기 파싱 + 프리플랍 GTO 차트
 *
 * 표기법: "QQ+, 22-77, A2s+, KTo+, A5s-A2s, AK, KQs:0.5"
 *   :0.5 → 혼합 빈도 (50% 확률로 해당 액션)
 *
 * 차트 값은 100BB 캐시게임 기준 솔버 차트들(GTO Wizard·Upswing·PokerCoaching 등 공개 자료)의
 * 공통 골격을 근사한 것. 포지션은 "버튼에서 몇 칸 앞인지(뒤에 남은 플레이어 수)"로 키를 잡아
 * 2~10인 어느 테이블 크기에도 같은 논리로 적용된다.
 */
(function (root) {
  'use strict';
  const H = root.Holdem;
  const RANKS = H.Cards.RANKS;
  const RI = {};
  for (let i = 0; i < 13; i++) RI[RANKS[i]] = i;

  function makeLabel(r1, r2, suited) {
    const hi = Math.max(r1, r2), lo = Math.min(r1, r2);
    if (hi === lo) return RANKS[hi] + RANKS[hi];
    return RANKS[hi] + RANKS[lo] + (suited ? 's' : 'o');
  }
  const handClass = (c1, c2) => makeLabel(c1 >> 2, c2 >> 2, (c1 & 3) === (c2 & 3));

  // 13x13 그리드 (0행/0열 = A). 대각선=페어, 우상단=수딧, 좌하단=오프수트
  const GRID = [];
  for (let r = 0; r < 13; r++) {
    const row = [];
    for (let c = 0; c < 13; c++) {
      const ri = 12 - r, ci = 12 - c;
      row.push(r === c ? makeLabel(ri, ri) : makeLabel(ri, ci, r < c));
    }
    GRID.push(row);
  }
  const ALL_LABELS = GRID.flat();

  const COMBOS = {};
  for (const lab of ALL_LABELS) {
    const list = [];
    const a = RI[lab[0]], b = RI[lab[1]];
    if (lab.length === 2) {
      for (let s1 = 0; s1 < 4; s1++) for (let s2 = s1 + 1; s2 < 4; s2++) list.push([a * 4 + s1, a * 4 + s2]);
    } else if (lab[2] === 's') {
      for (let s = 0; s < 4; s++) list.push([a * 4 + s, b * 4 + s]);
    } else {
      for (let s1 = 0; s1 < 4; s1++) for (let s2 = 0; s2 < 4; s2++) if (s1 !== s2) list.push([a * 4 + s1, b * 4 + s2]);
    }
    COMBOS[lab] = list;
  }
  const combosOf = (lab) => COMBOS[lab] || [];

  const R = '([2-9TJQKA])';
  function withSuffix(base, suf) {
    if (suf === 's' || suf === 'o') return [base + suf];
    return [base + 's', base + 'o'];
  }
  function expandToken(tok) {
    let m;
    if ((m = tok.match(new RegExp(`^${R}\\1\\+$`)))) {
      const out = [];
      for (let r = RI[m[1]]; r <= 12; r++) out.push(RANKS[r] + RANKS[r]);
      return out;
    }
    if ((m = tok.match(new RegExp(`^${R}\\1-${R}\\2$`)))) {
      const a = RI[m[1]], b = RI[m[2]];
      const out = [];
      for (let r = Math.min(a, b); r <= Math.max(a, b); r++) out.push(RANKS[r] + RANKS[r]);
      return out;
    }
    if ((m = tok.match(new RegExp(`^${R}\\1$`)))) return [tok];
    if ((m = tok.match(new RegExp(`^${R}${R}([so]?)\\+$`)))) {
      const hi = RI[m[1]], lo = RI[m[2]];
      const out = [];
      for (let r = lo; r < hi; r++) out.push(...withSuffix(RANKS[hi] + RANKS[r], m[3]));
      return out;
    }
    if ((m = tok.match(new RegExp(`^${R}${R}([so]?)-${R}${R}([so]?)$`)))) {
      const hi = RI[m[1]], a = RI[m[2]], b = RI[m[5]];
      const out = [];
      for (let r = Math.min(a, b); r <= Math.max(a, b); r++) out.push(...withSuffix(RANKS[hi] + RANKS[r], m[3]));
      return out;
    }
    if ((m = tok.match(new RegExp(`^${R}${R}([so]?)$`)))) return withSuffix(m[1] + m[2], m[3]);
    throw new Error('레인지 표기 오류: ' + tok);
  }

  function parseRange(str) {
    const map = new Map();
    if (!str) return map;
    for (const raw of str.split(',')) {
      const t = raw.trim();
      if (!t) continue;
      const [h, f] = t.split(':');
      const freq = f === undefined ? 1 : parseFloat(f);
      for (const lab of expandToken(h.trim())) {
        if (!COMBOS[lab]) throw new Error('레인지 표기 오류: ' + t);
        map.set(lab, freq);
      }
    }
    return map;
  }

  function rangePct(map) {
    let c = 0;
    for (const [lab, f] of map) c += combosOf(lab).length * f;
    return (c / 1326) * 100;
  }

  const ALL_RANGE = new Map(ALL_LABELS.map((l) => [l, 1]));

  /* ───────────────────── 차트 정의 ─────────────────────
   * raise: 레이즈(오픈/3벳/4벳…) 빈도,  call: 레이즈하지 않을 때 콜 빈도
   */
  const CHART_DEFS = {
    // ── 오픈 레이즈 (RFI). 숫자 = 버튼까지 남은 칸 수 ──
    'RFI:7': { group: '오픈(RFI)', title: 'UTG — 10인 테이블 (버튼 7칸 앞)', raise: '77+, A9s+, A5s:0.5, KTs+, QJs, JTs:0.5, AQo+, AJo:0.5, KQo:0.5' },
    'RFI:6': { group: '오픈(RFI)', title: 'UTG — 9인 테이블 (버튼 6칸 앞)', raise: '66+, A8s+, A5s, A4s:0.5, KTs+, QTs+, JTs, AJo+, KQo' },
    'RFI:5': { group: '오픈(RFI)', title: 'UTG+1 — 9인 / UTG — 8인 (5칸 앞)', raise: '55+, A7s+, A5s-A4s, KTs+, QTs+, JTs, T9s:0.5, AJo+, KQo, ATo:0.5' },
    'RFI:4': { group: '오픈(RFI)', title: 'UTG+2 — 9인 / UTG — 7인 (4칸 앞)', raise: '44+, 33:0.5, A3s+, KTs+, K9s:0.5, QTs+, JTs, T9s, 98s:0.3, ATo+, KJo+:0.7' },
    'RFI:3': { group: '오픈(RFI)', title: 'LJ — 6인 UTG (3칸 앞)', raise: '33+, 22:0.5, A2s+, K9s+, K8s:0.5, Q9s+, J9s+, T9s, 98s:0.5, 87s:0.3, ATo+, KJo+, QJo:0.7' },
    'RFI:2': { group: '오픈(RFI)', title: 'HJ (2칸 앞)', raise: '22+, A2s+, K8s+, K7s:0.5, Q9s+, J9s+, T8s+, 98s, 87s, 76s:0.5, ATo+, A9o:0.5, KJo+, KTo:0.5, QJo' },
    'RFI:1': { group: '오픈(RFI)', title: 'CO (1칸 앞)', raise: '22+, A2s+, K5s+, Q8s+, J8s+, T8s+, 97s+, 87s, 76s, 65s, 54s:0.5, A8o+, A5o:0.5, KTo+, QTo+, JTo' },
    'RFI:BTN': { group: '오픈(RFI)', title: 'BTN', raise: '22+, A2s+, K2s+, Q4s+, J6s+, T6s+, 96s+, 85s+, 75s+, 64s+, 54s, 43s:0.5, A2o+, K9o+, K8o:0.5, Q9o+, J9o+, T9o, 98o:0.5' },
    'RFI:SB': { group: '오픈(RFI)', title: 'SB (블라인드 배틀, 3BB)', raise: '22+, A2s+, K2s+, Q5s+, J7s+, T7s+, 97s+, 86s+, 75s+, 65s, 54s, A2o+, K9o+, QTo+, JTo, T9o:0.5' },
    'RFI:HU_BTN': { group: '오픈(RFI)', title: '헤즈업 BTN/SB', raise: '22+, A2s+, K2s+, Q2s+, J2s+, T2s+, 92s+, 84s+, 73s+, 63s+, 52s+, 42s+, 32s, A2o+, K2o+, Q3o+, J5o+, T6o+, 96o+, 86o+, 75o+, 65o, 54o' },

    // ── 오픈에 대한 대응: VS_OPEN:<오프너>:<나> ──
    'VS_OPEN:EP:IP': { group: '오픈 대응', title: 'EP 오픈 vs 뒤 포지션(IP)', raise: 'QQ+, AKs, AKo, A5s:0.5, A4s:0.3', call: 'JJ-77, AQs-ATs, KQs, KJs, QJs, JTs, T9s:0.5, AQo:0.5' },
    'VS_OPEN:EP:SB': { group: '오픈 대응', title: 'EP 오픈 vs SB', raise: 'JJ+, AQs+, AKo, KQs:0.5, A5s:0.5', call: '' },
    'VS_OPEN:EP:BB': { group: '오픈 대응', title: 'EP 오픈 vs BB', raise: 'QQ+, AKs, AKo, A5s:0.5', call: '22-JJ, A2s-AQs, K6s+, Q8s+, J8s+, T8s+, 97s+, 86s+, 76s, 65s, 54s, ATo-AQo, KQo, KJo:0.5, QJo:0.5' },
    'VS_OPEN:MP:IP': { group: '오픈 대응', title: 'HJ 오픈 vs IP', raise: 'JJ+, AQs+, AKo, AJs:0.5, KQs:0.5, A5s, A4s:0.5', call: 'TT-66, ATs-AJs, KJs+, QJs, JTs, T9s, 98s:0.5, AQo:0.7' },
    'VS_OPEN:MP:SB': { group: '오픈 대응', title: 'HJ 오픈 vs SB', raise: 'TT+, AJs+, KQs, AQo+, A5s, A4s, KJs:0.5', call: '' },
    'VS_OPEN:MP:BB': { group: '오픈 대응', title: 'HJ 오픈 vs BB', raise: 'JJ+, AQs+, AKo, A5s, A4s:0.5', call: '22-TT, A2s-AJs, K5s+, Q7s+, J7s+, T7s+, 96s+, 86s+, 75s+, 65s, 54s, ATo-AQo, KTo+, QTo+, JTo' },
    'VS_OPEN:CO:IP': { group: '오픈 대응', title: 'CO 오픈 vs BTN', raise: 'TT+, AJs+, KQs, AQo+, A5s-A3s, K9s:0.4, 76s:0.3', call: '22-99, A6s-ATs, KTs-KJs, QTs+, J9s+, T9s, 98s, 87s, 76s:0.7, AJo, KQo' },
    'VS_OPEN:CO:SB': { group: '오픈 대응', title: 'CO 오픈 vs SB', raise: '99+, ATs+, KJs+, QJs, AJo+, KQo, A5s-A2s, K9s:0.5', call: '' },
    'VS_OPEN:CO:BB': { group: '오픈 대응', title: 'CO 오픈 vs BB', raise: 'TT+, AJs+, KQs, AQo+, A5s-A3s, J9s:0.4', call: '22-99, A2s-ATs, K2s-KJs, Q5s+, J7s+, T7s+, 96s+, 85s+, 75s+, 64s+, 54s, A7o-AJo, K9o+, Q9o+, J9o+, T9o' },
    'VS_OPEN:BTN:SB': { group: '오픈 대응', title: 'BTN 오픈 vs SB', raise: '88+, A8s+, KTs+, QTs+, JTs, ATo+, KJo+, A5s-A2s, K9s, Q9s:0.5, J9s:0.5, T9s:0.5, 76s:0.3', call: '' },
    'VS_OPEN:BTN:BB': { group: '오픈 대응', title: 'BTN 오픈 vs BB', raise: '99+, ATs+, KJs+, AJo+, KQo, A5s-A2s, K9s:0.5, Q9s:0.5, 76s:0.4, 65s:0.4', call: '22-88, A2s-A9s, K2s-KTs, Q2s-QJs, J5s+, T6s+, 95s+, 85s+, 74s+, 63s+, 53s+, 43s, A2o-ATo, K7o+, Q8o+, J8o+, T8o+, 98o, 87o' },
    'VS_OPEN:SB:BB': { group: '오픈 대응', title: 'SB 오픈 vs BB', raise: '88+, A9s+, KTs+, QJs, ATo+, KJo+, A5s-A2s, K8s:0.5, Q9s:0.5, 65s:0.3', call: '22-77, A2s-A8s, K2s-K9s, Q2s-QTs, J4s+, T5s+, 95s+, 84s+, 74s+, 63s+, 53s+, 43s, A2o-A9o, K5o-KTo, Q8o+, J8o+, T8o+, 97o+, 87o, 76o' },
    'VS_OPEN:HU:BB': { group: '오픈 대응', title: '헤즈업 BTN 오픈 vs BB', raise: '77+, A8s+, A5s-A2s, KTs+, QTs+, JTs, ATo+, KJo+, K9s:0.5, 76s:0.4, 65s:0.4', call: '22-66, A2s-A7s, K2s-K9s, Q2s-Q9s, J4s-J9s, T5s-T9s, 95s+, 85s+, 74s+, 63s+, 53s+, 43s, A2o-A9o, K5o-KTo, Q7o+, J7o+, T7o+, 97o+, 86o+, 76o, 65o' },

    // ── 3벳 이후 ──
    'VS_3BET:early': { group: '3벳 이후', title: '얼리 오픈 후 3벳 받음', raise: 'KK+, AKs, QQ:0.5, AKo:0.6, A5s:0.3', call: 'QQ-88, AKo, AQs-ATs, KQs, KJs:0.5, QJs:0.5, JTs:0.5' },
    'VS_3BET:late': { group: '3벳 이후', title: '레이트(CO/BTN/SB) 오픈 후 3벳 받음', raise: 'QQ+, AKs, AKo, JJ:0.3, A5s-A4s:0.4, K9s:0.2', call: 'JJ-55, AQs-A9s, KTs+, QTs+, J9s+, T9s, 98s, 87s:0.5, 76s:0.5, AQo, AJo:0.5, KQo:0.5' },
    'COLD_3BET': { group: '3벳 이후', title: '오픈+3벳 앞에서 (콜드)', raise: 'KK+, AKs', call: 'QQ-JJ, AKo, AQs:0.5' },
    'VS_4BET': { group: '3벳 이후', title: '3벳 후 4벳 받음 (5벳=올인)', raise: 'KK+, AKs, AKo:0.5, QQ:0.3', call: 'QQ, JJ:0.4, AKo, AQs:0.3' },
    'COLD_4BET': { group: '3벳 이후', title: '4벳 앞에서 (콜드)', raise: 'KK+, AKs:0.5', call: '' },
    'VS_5BET': { group: '3벳 이후', title: '5벳 이상', raise: 'QQ+, AKs, AKo', call: '' },

    // ── 림프 팟 ──
    'ISO_BB': { group: '림프 팟', title: 'BB에서 림퍼 상대 레이즈', raise: 'TT+, AQs+, AKo, AJs:0.5, KQs:0.5, A5s:0.3', call: '' },
    'LIMP_BEHIND': { group: '림프 팟', title: '림프 뒤 오버림프/SB 컴플리트', raise: '', call: '22-99, A2s-A9s, KTs, QTs, JTs, T9s, 98s, 87s, 76s, 65s' },
    'LIMP_EST': { group: '림프 팟', title: '(추정) 림프 레인지', raise: '', call: '22+, A2s+, K2s+, Q5s+, J7s+, T7s+, 96s+, 85s+, 75s+, 64s+, 54s, A2o+, K9o+, Q9o+, J9o+, T9o' },
  };

  const cache = {};
  function getChart(key) {
    if (cache[key]) return cache[key];
    const def = CHART_DEFS[key];
    if (!def) return null;
    const c = { key, group: def.group, title: def.title, raise: parseRange(def.raise || ''), call: parseRange(def.call || '') };
    cache[key] = c;
    return c;
  }

  // ── 포지션 유틸 ──
  // posKey: 숫자(버튼까지 남은 칸, 1=CO) | 'BTN' | 'SB' | 'BB' | 'HU_BTN'
  function openerCat(posKey) {
    if (posKey === 'HU_BTN') return 'HU';
    if (posKey === 'SB' || posKey === 'BTN') return posKey;
    if (posKey === 'BB') return 'SB'; // BB가 오픈하는 경우는 사실상 없음 — 가장 넓은 쪽으로
    if (posKey === 1) return 'CO';
    if (posKey === 2) return 'MP';
    return 'EP';
  }
  const heroCat = (posKey) => (posKey === 'SB' || posKey === 'BB' ? posKey : 'IP');
  function vsOpenKey(openerPos, heroPos) {
    const k = `VS_OPEN:${openerCat(openerPos)}:${heroCat(heroPos)}`;
    if (CHART_DEFS[k]) return k;
    // 존재하지 않는 조합 (예: BTN 오픈 vs IP) → 가장 가까운 것
    if (heroCat(heroPos) === 'IP') return 'VS_OPEN:CO:IP';
    return 'VS_OPEN:BTN:BB';
  }
  function rfiKey(posKey) {
    if (typeof posKey === 'number') return 'RFI:' + Math.min(7, Math.max(1, posKey));
    if (posKey === 'BB') return 'RFI:SB';
    return 'RFI:' + posKey;
  }
  // 한 칸 넓게(숏스택 푸시) / 한 칸 좁게(림퍼 아이솔)
  function widerKey(posKey) {
    if (typeof posKey === 'number') return posKey <= 1 ? 'RFI:BTN' : rfiKey(posKey - 1);
    if (posKey === 'SB') return 'RFI:BTN';
    return rfiKey(posKey);
  }
  function tighterKey(posKey) {
    if (typeof posKey === 'number') return rfiKey(posKey + 1);
    if (posKey === 'BTN') return 'RFI:1';
    if (posKey === 'SB') return 'RFI:2';
    if (posKey === 'HU_BTN') return 'RFI:BTN';
    return 'RFI:3';
  }

  H.Ranges = {
    GRID, ALL_LABELS, ALL_RANGE, CHART_DEFS,
    handClass, combosOf, parseRange, rangePct, getChart,
    openerCat, heroCat, vsOpenKey, rfiKey, widerKey, tighterKey,
  };
})(typeof window !== 'undefined' ? window : globalThis);
