'use strict';
/* 보는 사람마다 따로 만드는 게임 상태 (보안 핵심 — 기획서 §5-4)
 *
 * 원칙: 허용 목록(whitelist)에 적힌 필드만 복사한다. 엔진 객체를 그대로 보내지 않는다.
 * - 홀카드: 본인 좌석이거나 쇼다운에서 공개(shown)된 경우에만. 그 밖에는 빈 배열 + 장 수만
 * - 족보 이름·best5: 공개된 경우에만
 * - deck, score, history(전원 카드 포함)는 절대 보내지 않음
 * 클라이언트 가이드/힌트가 쓰는 공개 정보(액션 기록, 포지션, 팟 등)는 그대로 보낸다.
 */

const PLAYER_FIELDS = ['id', 'name', 'isHuman', 'profile', 'stack', 'bet', 'total', 'folded', 'allIn', 'inHand', 'out',
  'posKey', 'posLabel', 'shown', 'won', 'net', 'place', 'needsRebuy', 'hasActed', 'canRaise', 'buyIn', 'rebuys', 'startStack'];
const GAME_FIELDS = ['handNo', 'street', 'button', 'toAct', 'sb', 'bb', 'ante', 'level', 'currentBet', 'minRaise', 'handOver',
  'runoutPending', 'gameOver', 'raiseCount', 'openerPid', 'lastAggressorPid', 'sbPid', 'bbPid'];
const ACTION_FIELDS = ['street', 'pid', 'type', 'to', 'amount', 'isRaise', 'full', 'allIn', 'raisesBefore', 'openerPid', 'potBefore',
  'toCall', 'currentBetBefore', 'blind'];
const CFG_FIELDS = ['mode', 'levelHands', 'bbAnte', 'sb', 'bb', 'ante', 'autoRebuy'];

const pick = (src, fields) => { const o = {}; for (const k of fields) if (src[k] !== undefined) o[k] = src[k]; return o; };
const copyJSON = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

function playerView(p, viewerSeat) {
  const o = pick(p, PLAYER_FIELDS);
  o.lastAction = p.lastAction ? pick(p.lastAction, ['type', 'to', 'amount']) : null;
  const visible = p.id === viewerSeat || p.shown;
  o.cards = visible && p.cards ? p.cards.slice() : [];
  o.nCards = p.cards ? p.cards.length : 0;
  if (p.shown) { o.handName = p.handName || ''; o.best5 = p.best5 ? p.best5.slice() : null; }
  return o;
}

function resultView(result) {
  if (!result) return null;
  return {
    type: result.type,
    pots: result.pots.map((pt) => ({ index: pt.index, amount: pt.amount, winners: pt.winners.slice(), handName: pt.handName || '', eligible: pt.eligible ? pt.eligible.slice() : undefined })),
  };
}

/* viewerSeat: 보는 사람의 좌석 번호 (관전자면 -1) */
function gameView(game, viewerSeat) {
  if (!game) return null;
  const o = pick(game, GAME_FIELDS);
  o.board = game.board.slice();
  o.order = game.order ? game.order.slice() : [];
  o.streetAggressor = Object.assign({}, game.streetAggressor || {});
  o.cfg = pick(game.cfg, CFG_FIELDS);
  o.result = resultView(game.result);
  o.actions = game.actions.map((a) => pick(a, ACTION_FIELDS));
  o.players = game.players.map((p) => playerView(p, viewerSeat));
  return o;
}

/* 엔진 이벤트 → 공개 이벤트 (player 객체 대신 pid만) */
function eventView(ev) {
  switch (ev.type) {
    case 'handStart': return { type: 'handStart', handNo: ev.handNo };
    case 'action': return { type: 'action', pid: ev.player.id, rec: pick(ev.rec, ACTION_FIELDS) };
    case 'street': return { type: 'street', street: ev.street, board: ev.board.slice() };
    case 'runout': return { type: 'runout' };
    case 'refund': return { type: 'refund', pid: ev.pid, amount: ev.amount };
    case 'handEnd': return { type: 'handEnd', result: resultView(ev.result) };
    case 'level': return { type: 'level', level: ev.level, sb: ev.sb, bb: ev.bb, ante: ev.ante };
    case 'eliminated': return { type: 'eliminated', pid: ev.player.id, place: ev.place ?? null };
    case 'rebuy': return { type: 'rebuy', pid: ev.player.id, amount: ev.amount };
    case 'gameOver': return { type: 'gameOver', pid: ev.winner.id };
    // 서버가 만드는 좌석 이벤트
    case 'seat': return { type: 'seat', seat: ev.seat, change: ev.change, nickname: ev.nickname ?? null };
    default: return null;
  }
}

module.exports = { gameView, playerView, eventView, copyJSON, PLAYER_FIELDS, GAME_FIELDS, ACTION_FIELDS };
