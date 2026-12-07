// node tests/run-tests.js
const path = require('path');
const files = ['cards', 'evaluator', 'ranges', 'equity', 'engine', 'strategy', 'guide', 'source-local'];
for (const f of files) require(path.join(__dirname, '..', 'js', f + '.js'));
const H = globalThis.Holdem;
const { parseCard } = H.Cards;
const Ev = H.Evaluator;

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) pass++; else { fail++; console.log('  ✗ ' + msg); } }
const hand = (s) => s.split(' ').map(parseCard);
const ev = (s) => Ev.evaluate(hand(s));

console.log('▶ 핸드 평가기');
ok(Ev.category(ev('As Ks Qs Js Ts 2c 3d')) === 8, '로열 플러시');
ok(Ev.describe(ev('As Ks Qs Js Ts 2c 3d')) === '로열 플러시', '로열 이름');
ok(Ev.category(ev('Ah 2c 3d 4s 5h Kd Kc')) === 4, '휠 스트레이트');
ok(ev('6h 2c 3d 4s 5h Kd Kc') > ev('Ah 2c 3d 4s 5h Kd Kc'), '6하이 > 휠');
ok(Ev.category(ev('Kh Kd Kc 2s 2h 2d 9c')) === 6, '트리플 2개 → 풀하우스');
ok(Ev.describe(ev('Kh Kd Kc 2s 2h 2d 9c')) === '풀하우스 K / 2', '풀하우스 이름');
ok(Ev.category(ev('Ah Kh 9h 4h 2h 2s 2d')) === 5, '플러시 > 트리플');
ok(Ev.category(ev('Ah Kh 9h 4h 2h 2s 9d')) === 5, '플러시 > 투페어');
ok(Ev.category(ev('Ah Kh 9h 4h 2h 3s 7d')) === 5, '플러시');
ok(ev('Ah Ad Kc Qs 9h 3d 2c') > ev('Ah Ad Kc Js 9h 3d 2c'), '킥커 비교');
ok(ev('Ah Ad Kc Ks 9h 3d 2c') === ev('Ac As Kh Kd 9s 3c 2d'), '동일 핸드 타이');
ok(Ev.category(ev('9h 9d 9c 9s Ah 3d 2c')) === 7, '포카드');
ok(ev('Ah Ad Ac Kd Ks Qh Qd') > ev('Ah Ad Ac Qs Qc Kh Jd'), 'AAA-KK > AAA-QQ');

console.log('▶ 레인지 파서');
const R = H.Ranges;
ok(R.combosOf('AA').length === 6 && R.combosOf('AKs').length === 4 && R.combosOf('AKo').length === 12, '콤보 수');
ok(Math.abs(R.rangePct(R.ALL_RANGE) - 100) < 1e-9, '전체 = 100%');
ok(R.parseRange('QQ+').size === 3, 'QQ+');
ok(R.parseRange('A2s+').size === 12, 'A2s+');
ok(R.parseRange('K9o+').size === 4, 'K9o+');
ok(R.parseRange('22-55').size === 4, '22-55');
ok(R.parseRange('A5s-A2s').size === 4, 'A5s-A2s');
ok(R.parseRange('AK').size === 2, 'AK = s+o');
for (const key of Object.keys(R.CHART_DEFS)) {
  try { R.getChart(key); ok(true); } catch (e) { ok(false, key + ': ' + e.message); }
}
const rfi = ['RFI:7', 'RFI:6', 'RFI:5', 'RFI:4', 'RFI:3', 'RFI:2', 'RFI:1', 'RFI:BTN', 'RFI:SB', 'RFI:HU_BTN'];
console.log('   RFI %: ' + rfi.map((k) => k.slice(4) + '=' + R.rangePct(R.getChart(k).raise).toFixed(1)).join('  '));

console.log('▶ 에쿼티');
const eqAA = H.Equity.equity(hand('Ah Ad'), [], [null], 4000);
ok(eqAA > 0.82 && eqAA < 0.88, 'AA vs 랜덤 ≈ 85% (' + eqAA.toFixed(3) + ')');
const d = H.Equity.buildDist(R.parseRange('KK'), new Uint8Array(52));
const eqAK = H.Equity.equity(hand('Ah Kd'), [], [d], 4000);
ok(eqAK > 0.26 && eqAK < 0.36, 'AKo vs KK ≈ 30% (' + eqAK.toFixed(3) + ')');

console.log('▶ 사이드팟');
{
  const pl = [
    { id: 0, inHand: true, folded: false, total: 100 },
    { id: 1, inHand: true, folded: false, total: 300 },
    { id: 2, inHand: true, folded: false, total: 300 },
    { id: 3, inHand: true, folded: true, total: 50 },
  ];
  const pots = H.Game.computePots(pl);
  ok(pots.length === 2 && pots[0].amount === 350 && pots[1].amount === 400, '메인 350 / 사이드 400');
  ok(pots[0].eligible.length === 3 && pots[1].eligible.length === 2, '자격자');
}

console.log('▶ 봇끼리 대량 시뮬레이션 (칩 보존·규칙 검증)');
function simulate(nPlayers, hands, cfgExtra) {
  const players = [];
  for (let i = 0; i < nPlayers; i++) players.push({ name: 'B' + i, stack: 2000 + Math.floor(Math.random() * 18000), profile: 'gto' });
  const g = new H.Game(Object.assign({ players, sb: 50, bb: 100, ante: 0, autoRebuy: true }, cfgExtra));
  const total0 = () => g.players.reduce((s, p) => s + p.stack + p.total, 0) - g.players.reduce((s, p) => s + p.invested, 0);
  let errors = 0, played = 0;
  for (let h = 0; h < hands; h++) {
    if (!g.startHand()) break;
    played++;
    let guard = 0;
    while (!g.handOver) {
      if (++guard > 500) { errors++; console.log('  무한루프'); break; }
      if (g.runoutPending) { g.dealNextStreet(); continue; }
      const p = g.players[g.toAct];
      const L = g.legal(p);
      if (L.toCall > p.stack) errors++;
      const dcs = H.Strategy.decide(g, p, { iters: 60 });
      g.act(p.id, dcs.type, dcs.amount);
    }
    const inv = g.players.reduce((s, p) => s + p.invested, 0);
    const stacks = g.players.reduce((s, p) => s + p.stack, 0);
    if (stacks !== inv) { errors++; console.log(`  칩 불일치 핸드#${g.handNo}: ${stacks} vs ${inv}`); break; }
    if (g.players.some((p) => p.stack < 0)) { errors++; console.log('  음수 스택'); break; }
    if (g.board.length !== 5 && g.result.type === 'showdown') { errors++; console.log('  쇼다운인데 보드 미완성'); }
  }
  return { errors, played, g };
}
const t0 = Date.now();
for (const [n, hands, extra] of [[2, 300, {}], [3, 300, {}], [6, 600, {}], [9, 400, { ante: 10 }], [10, 200, { ante: 100, bbAnte: true }], [6, 2000, { mode: 'tournament', levelHands: 5 }]]) {
  const r = simulate(n, hands, extra);
  ok(r.errors === 0, `${n}인 ${JSON.stringify(extra)} 에러 ${r.errors}`);
  console.log(`   ${n}인 ${JSON.stringify(extra)}: ${r.played}핸드 OK` + (extra.mode ? ` (남은 인원 ${r.g.players.filter((p) => !p.out).length}, 레벨 ${r.g.level})` : ''));
}
console.log(`   소요 ${Date.now() - t0}ms`);

console.log('▶ 규칙 시나리오');
{
  // 헤즈업: 버튼이 SB, 프리플랍 먼저 / 포스트플랍 나중
  const g = new H.Game({ players: [{ name: 'A', stack: 1000 }, { name: 'B', stack: 1000 }], sb: 5, bb: 10, buttonSeat: 0 });
  g.startHand();
  ok(g.players[0].bet === 5 && g.players[1].bet === 10, 'HU 블라인드: 버튼=SB');
  ok(g.toAct === 0, 'HU 프리플랍 버튼 먼저');
  g.act(0, 'call'); g.act(1, 'check');
  ok(g.street === 'flop' && g.toAct === 1, 'HU 플랍 BB 먼저');
  // 최소 레이즈
  g.act(1, 'raise', 20);
  ok(g.legal(g.players[0]).minTo === 40, '최소 레이즈 = 직전 레이즈 크기');
}
{
  // 불완전 올인 레이즈는 리오픈 안 됨
  const g = new H.Game({ players: [{ name: 'A', stack: 1000 }, { name: 'B', stack: 1000 }, { name: 'C', stack: 130 }], sb: 5, bb: 10, buttonSeat: 0 });
  g.startHand(); // BTN=A, SB=B, BB=C → A 먼저
  g.act(0, 'raise', 100);   // A 100
  g.act(1, 'call');         // B 100
  g.act(2, 'allin');        // C 130 (증가분 30 < 90) → 불완전
  ok(g.toAct === 0 && !g.legal(g.players[0]).canRaise, '불완전 올인 후 A는 리레이즈 불가');
  g.act(0, 'call');
  ok(g.toAct === 1 && !g.legal(g.players[1]).canRaise, 'B도 리레이즈 불가');
}
{
  // 언콜드 벳 반환
  const g = new H.Game({ players: [{ name: 'A', stack: 1000 }, { name: 'B', stack: 300 }], sb: 5, bb: 10, buttonSeat: 0, autoRebuy: false });
  g.startHand();
  g.act(0, 'raise', 1000); // A 올인 1000
  g.act(1, 'call');        // B 300 올인
  while (g.runoutPending) g.dealNextStreet();
  ok(g.handOver && g.players[0].stack + g.players[1].stack === 1300, `언콜드 반환 후 칩 보존 (${g.players[0].stack}+${g.players[1].stack}, over=${g.handOver}, street=${g.street})`);
  ok(g.players[0].stack >= 700, 'A는 최소 700 돌려받음');
}

console.log('▶ 성향');
{
  const { measure } = require('./profile-sim.js');
  const { st, errors } = measure(1500, 40);
  const v = (k) => st[k].vpip / st[k].hands, pf = (k) => st[k].pfr / st[k].hands;
  ok(errors === 0, '성향 시뮬레이션 에러 없음');
  ok(v('nit') < v('gto') && v('gto') < v('lag') && v('gto') < v('station'), `VPIP 순서 nit<gto<lag,station (${['nit', 'gto', 'lag', 'station'].map((k) => (v(k) * 100).toFixed(0)).join('/')})`);
  ok(pf('station') < pf('gto') && pf('gto') < pf('lag'), `PFR 순서 station<gto<lag (${['station', 'gto', 'lag'].map((k) => (pf(k) * 100).toFixed(0)).join('/')})`);
  const S = H.Strategy, gto = S.PROFILES.gto;
  ok(JSON.stringify(S.profileFreq(gto, 'AKs', 0.5, 0.3, 20, true)) === JSON.stringify({ r: 0.5, c: 0.3 }), 'GTO 는 차트 그대로');
}

console.log('▶ 가이드');
{
  const g = new H.Game({ players: [{ name: '나', stack: 10000, isHuman: true }, { name: 'B', stack: 10000 }, { name: 'C', stack: 10000 }, { name: 'D', stack: 10000 }, { name: 'E', stack: 10000 }, { name: 'F', stack: 10000 }], sb: 50, bb: 100 });
  g.startHand();
  let guard = 0;
  while (!g.handOver && guard++ < 100) {
    if (g.runoutPending) { g.dealNextStreet(); continue; }
    const p = g.players[g.toAct];
    const info = H.Guide.analyze(g, p, { iters: 200 });
    ok(info && info.headline && Array.isArray(info.sections), '가이드 결과 구조');
    const dcs = H.Strategy.decide(g, p, { iters: 60 });
    g.act(p.id, dcs.type, dcs.amount);
  }
}

/* ───────── 진행 소스 (LocalSource): 비동기 ───────── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkPlayers = (n) => Array.from({ length: n }, (_, i) => ({ name: i ? 'B' + i : '나', stack: 10000, isHuman: i === 0, profile: 'gto' }));
const fast = { botDelay: 0, runoutDelay: 0, nextDelay: 0, resumeDelay: 0, botIters: 40 };

async function sourceTests() {
  console.log('▶ 진행 소스');
  {
    // 사람 1 + 봇 5, 자동 진행 60핸드: 칩 보존, 오류 없음, 사람 차례마다 turn 이벤트
    const src = new H.LocalSource(Object.assign({ game: { players: mkPlayers(6), sb: 50, bb: 100 }, autoNext: true }, fast));
    let hands = new Set(), errors = 0, turns = 0, chipErr = 0, newHands = 0;
    src.on((ev, g) => {
      if (ev.type === 'newHand') newHands++;
      if (ev.type === 'actError') errors++;
      if (ev.type === 'turn') {
        turns++;
        ok(src.isMyTurn() && ev.player.isHuman, 'turn 이벤트는 사람 차례에만');
        const d = H.Strategy.decide(g, ev.player, { iters: 40 });
        setTimeout(() => src.act(d.type, d.amount), 0);
      }
      if (ev.type === 'handOver' && !hands.has(g.handNo)) {
        hands.add(g.handNo);
        const inv = g.players.reduce((s, p) => s + p.invested, 0), st = g.players.reduce((s, p) => s + p.stack, 0);
        if (inv !== st) chipErr++;
        if (hands.size >= 60) src.stop();
      }
    });
    src.start();
    for (let i = 0; i < 400 && hands.size < 60; i++) await sleep(25);
    src.stop();
    ok(hands.size >= 60, `자동 진행 60핸드 (${hands.size})`);
    ok(newHands === hands.size, `newHand 이벤트 수 = 핸드 수 (${newHands}/${hands.size})`);
    ok(errors === 0 && chipErr === 0, `오류 ${errors}, 칩 불일치 ${chipErr}`);
    ok(turns > 0, '사람 차례 발생');
    console.log(`   ${hands.size}핸드 · 사람 차례 ${turns}회`);
  }
  {
    // 시간 초과: UI가 처리하지 않으면 소스가 체크/폴드
    const players = [{ name: '나', stack: 10000, isHuman: true }, { name: 'B', stack: 10000 }];
    const src = new H.LocalSource(Object.assign({ game: { players, sb: 50, bb: 100, buttonSeat: 0 }, actionTimer: 1 }, fast));
    let timeout = null, ticks = 0;
    src.on((ev) => { if (ev.type === 'timeout') timeout = ev.action; if (ev.type === 'tick') ticks++; });
    src.start(); // HU 버튼=사람=SB → 프리플랍 먼저 행동, 콜할 금액 있음 → 폴드
    ok(src.isMyTurn() && src.timer && src.timer.total === 1, '타이머 시작');
    await sleep(1300);
    ok(timeout === 'fold' && ticks >= 1, `시간 초과 → 폴드 (${timeout})`);
    ok(src.game.handOver && src.game.players[0].folded, '자동 폴드 적용');
    src.stop();
  }
  {
    // 일시정지: 봇 진행이 멈추고, 해제하면 이어감
    const players = [{ name: '나', stack: 10000, isHuman: true }, { name: 'B', stack: 10000 }, { name: 'C', stack: 10000 }];
    const src = new H.LocalSource(Object.assign({ game: { players, sb: 50, bb: 100, buttonSeat: 2 } }, fast, { botDelay: 30 }));
    src.start(); // BTN=C, SB=나, BB=B → 3인 프리플랍은 버튼(C, 봇) 먼저
    src.setPaused(true);
    const before = src.game.actions.length;
    await sleep(100);
    ok(src.game.actions.length === before && src.game.toAct === 2, '일시정지 중 봇 진행 없음');
    ok(src.act('fold') === false, '일시정지 중 사람 액션 거부');
    src.setPaused(false);
    await sleep(100);
    ok(src.game.actions.length > before, '해제 후 진행 재개');
    src.stop();
  }
}

sourceTests().then(() => {
  console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
  process.exit(fail ? 1 : 0);
}, (e) => { console.error(e); process.exit(1); });
