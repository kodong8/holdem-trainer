'use strict';
/* WebSocket 메시지 형식 검증 (기획서 §4)
 * 클라이언트 → 서버: { t: '<종류>', ...필드 }  — 4KB 초과·형식 오류·알 수 없는 종류는 거부
 * 방 설정 값의 범위 검증은 room.js normalizeConfig 가 맡는다 (여기서는 형태만).
 */
const MAX_MSG_BYTES = 4096;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{22}$/;

const isInt = (x) => Number.isSafeInteger(x);
const isBool = (x) => typeof x === 'boolean';
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = (x, max) => typeof x === 'string' && x.length <= max;
const opt = (fn) => (x) => x === undefined || fn(x);

const SCHEMAS = {
  ping: {},
  'room.create': { name: (x) => isStr(x, 40), config: opt(isObj) },
  'room.update': { name: opt((x) => isStr(x, 40)), config: opt(isObj), seats: opt((x) => Array.isArray(x) && x.length <= 10 && x.every(isObj)) },
  'room.join': { roomId: (x) => typeof x === 'string' && ROOM_ID_RE.test(x) },
  'room.leave': {},
  'room.close': {},
  'seat.take': { seat: (x) => isInt(x) && x >= 0 && x < 10 },
  'seat.leave': {},
  'game.start': {},
  'game.pause': {},
  'game.resume': {},
  'game.next': {},
  act: {
    handNo: (x) => isInt(x) && x > 0,
    seq: (x) => isInt(x) && x >= 0,
    type: (x) => ['fold', 'check', 'call', 'raise', 'allin'].includes(x),
    amount: opt((x) => isInt(x) && x >= 0 && x <= 1e12),
    cm: opt(isBool),                    // 클라이언트가 계산한 차트 일치 여부 (통계용)
  },
  rebuy: {},
  sitOut: {},
  sitIn: {},
  kick: { userId: (x) => isInt(x) && x > 0 },
  lock: { locked: isBool },
};

/* raw(문자열/Buffer) → { msg } | { error } */
function parseMessage(raw) {
  const size = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length;
  if (size > MAX_MSG_BYTES) return { error: 'too_large' };
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch (e) { return { error: 'bad_json' }; }
  if (!isObj(msg) || typeof msg.t !== 'string') return { error: 'bad_message' };
  const schema = Object.prototype.hasOwnProperty.call(SCHEMAS, msg.t) ? SCHEMAS[msg.t] : null;
  if (!schema) return { error: 'unknown_type' };
  for (const k of Object.keys(msg)) {
    if (k === 't') continue;
    if (!Object.prototype.hasOwnProperty.call(schema, k)) return { error: 'unknown_field', field: k };
  }
  for (const [k, check] of Object.entries(schema)) {
    if (!check(msg[k])) return { error: 'bad_field', field: k };
  }
  return { msg };
}

module.exports = { parseMessage, MAX_MSG_BYTES, ROOM_ID_RE, SCHEMAS };
