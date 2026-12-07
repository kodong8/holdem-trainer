'use strict';
/* 브라우저와 같은 게임 엔진·봇 코드를 서버에서 그대로 불러온다 (js/*.js → globalThis.Holdem)
 * 주의: H.Cards.setSeed 는 테스트 전용. 서버 코드에서 절대 호출하지 않는다 (셔플 예측 방지).
 */
const path = require('node:path');

const FILES = ['cards', 'evaluator', 'ranges', 'equity', 'engine', 'strategy'];
for (const f of FILES) require(path.join(__dirname, '..', 'js', f + '.js'));

const H = globalThis.Holdem;
if (!globalThis.crypto || !globalThis.crypto.getRandomValues) throw new Error('crypto.getRandomValues 가 없습니다 (Node 20+ 필요)');

const cardsText = (cs) => (cs || []).map(H.Cards.cardStr).join(' ');

module.exports = { H, cardsText };
