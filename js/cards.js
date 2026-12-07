/* 카드 표현 · 덱 · 난수
 * 카드 = 정수 0..51  (rank * 4 + suit)
 * rank: 0='2' ... 12='A',  suit: 0=s 1=h 2=d 3=c
 */
(function (root) {
  'use strict';
  const H = (root.Holdem = root.Holdem || {});

  const RANKS = '23456789TJQKA';
  const SUITS = 'shdc';
  const SUIT_SYMBOL = { s: '♠', h: '♥', d: '♦', c: '♣' };

  const rankOf = (c) => c >> 2;
  const suitOf = (c) => c & 3;
  const cardStr = (c) => RANKS[rankOf(c)] + SUITS[suitOf(c)];
  const cardPretty = (c) => RANKS[rankOf(c)] + SUIT_SYMBOL[SUITS[suitOf(c)]];

  function parseCard(s) {
    const r = RANKS.indexOf(s[0].toUpperCase());
    const su = SUITS.indexOf(s[1].toLowerCase());
    if (r < 0 || su < 0) throw new Error('잘못된 카드: ' + s);
    return r * 4 + su;
  }

  // 테스트 재현용 시드 RNG (mulberry32). null이면 crypto 사용
  let seeded = null;
  function setSeed(seed) {
    if (seed == null) { seeded = null; return; }
    let a = seed >>> 0;
    seeded = function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 카드 셔플용: 암호학적 난수 + 모듈로 편향 제거
  function randInt(n) {
    if (seeded) return Math.floor(seeded() * n);
    const c = root.crypto;
    if (c && c.getRandomValues) {
      const buf = new Uint32Array(1);
      const limit = Math.floor(0x100000000 / n) * n;
      let x;
      do { c.getRandomValues(buf); x = buf[0]; } while (x >= limit);
      return x % n;
    }
    return Math.floor(Math.random() * n);
  }

  // 시뮬레이션/전략용 빠른 난수
  const random = () => (seeded ? seeded() : Math.random());

  class Deck {
    constructor() {
      this.cards = [];
      for (let i = 0; i < 52; i++) this.cards.push(i);
      this.shuffle();
    }
    shuffle() {
      const a = this.cards;
      for (let i = a.length - 1; i > 0; i--) {
        const j = randInt(i + 1);
        const t = a[i]; a[i] = a[j]; a[j] = t;
      }
      this.pos = 0;
    }
    deal() { return this.cards[this.pos++]; }
    burn() { this.pos++; }
  }

  H.Cards = { RANKS, SUITS, SUIT_SYMBOL, rankOf, suitOf, cardStr, cardPretty, parseCard, Deck, randInt, random, setSeed };
})(typeof window !== 'undefined' ? window : globalThis);
