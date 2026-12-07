'use strict';
/* 방 설정·이름 검증과 상수 (room.js 에서 사용) */
const crypto = require('node:crypto');
const { H } = require('./engine');

const BOT_NAMES = ['민준', '서연', '도윤', '지우', '하준', '서윤', '시우', '하은', '지호', '유나'];
const PROFILE_IDS = Object.keys(H.Strategy.PROFILES);
const MAX_STACK = 10_000_000;

const CONFIG_DEFAULTS = Object.freeze({
  v: 1, numSeats: 6, mode: 'cash', sb: 50, bb: 100, ante: 0, bbAnte: false, levelHands: 10, startStack: 10000,
  autoRebuy: true, buttonSeat: -1, actionTimer: 30, botDelay: 800, autoNext: true, nextDelay: 2500,
  replaceAfterSec: 120, eliminateAfterSec: 120, seatStacks: null,
});
const intIn = (lo, hi) => (x) => Number.isSafeInteger(x) && x >= lo && x <= hi;
const CONFIG_CHECKS = {
  numSeats: intIn(2, 10), mode: (x) => x === 'cash' || x === 'tournament',
  sb: intIn(1, 1_000_000), bb: intIn(2, 2_000_000), ante: intIn(0, 1_000_000), bbAnte: (x) => typeof x === 'boolean',
  levelHands: intIn(1, 100), startStack: intIn(2, MAX_STACK), autoRebuy: (x) => typeof x === 'boolean',
  buttonSeat: intIn(-1, 9), actionTimer: intIn(10, 120), botDelay: intIn(200, 3000), autoNext: (x) => typeof x === 'boolean',
  nextDelay: intIn(1000, 10000), replaceAfterSec: intIn(30, 600), eliminateAfterSec: intIn(30, 600),
};

/* 방 설정 정규화: 알 수 없는 키는 버리고, 범위를 벗어나면 오류.
 * seatStacks(좌석별 시작 칩)는 좌석 구성 변경(update.seats)으로만 바뀐다. */
function normalizeConfig(input, base = CONFIG_DEFAULTS) {
  const c = Object.assign({}, CONFIG_DEFAULTS, base);
  for (const [k, v] of Object.entries(input || {})) {
    if (!(k in CONFIG_CHECKS)) continue;
    if (!CONFIG_CHECKS[k](v)) return { error: 'bad_config', field: k };
    c[k] = v;
  }
  if (!(c.bb > c.sb)) return { error: 'bad_config', field: 'bb' };
  if (c.startStack < c.bb) return { error: 'bad_config', field: 'startStack' };
  if (c.buttonSeat >= c.numSeats) c.buttonSeat = -1;
  c.v = CONFIG_DEFAULTS.v;
  return { config: c };
}

/* 방 이름: 1~20자. 금지 문자는 FORBIDDEN_NAME_CHARS (HTML 특수문자·제어문자) */
const FORBIDDEN_NAME_CHARS = new Set(['<', '>', '"', "'", '&', String.fromCharCode(96)]);
function hasForbiddenChar(s) {
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127 || FORBIDDEN_NAME_CHARS.has(ch)) return true;
  }
  return false;
}
function normalizeName(name) {
  const s = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (s.length < 1 || s.length > 20 || hasForbiddenChar(s)) return { error: 'invalid_name' };
  return { name: s };
}

const newRoomId = () => crypto.randomBytes(16).toString('base64url');   // 128비트, 22자

const blankSeat = (seatNo) => ({
  seatNo, kind: 'open', userId: null, botProfile: null, stack: 0, humanStack: null, buyInTotal: 0, rebuys: 0,
  awaySince: null, eliminatedPlace: null, startStack: null,
  pending: null, takeoverUserId: null, leftExplicit: false, sitOutReq: null,
});

module.exports = { BOT_NAMES, PROFILE_IDS, MAX_STACK, CONFIG_DEFAULTS, normalizeConfig, normalizeName, hasForbiddenChar, newRoomId, blankSeat };
