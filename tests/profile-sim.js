// 성향별 VPIP / PFR / 3벳 / 공격성 측정: node tests/profile-sim.js [핸드수]
const path = require('path');
for (const f of ['cards', 'evaluator', 'ranges', 'equity', 'engine', 'strategy']) require(path.join(__dirname, '..', 'js', f + '.js'));
const H = globalThis.Holdem;

function measure(hands, iters, profs) {
  profs = profs || ['gto', 'nit', 'lag', 'station', 'random', 'gto'];
  const players = profs.map((p, i) => ({ name: p + i, stack: 10000, profile: p }));
  const g = new H.Game({ players, sb: 50, bb: 100, autoRebuy: true });
  const st = {};
  for (const p of profs) st[p] = st[p] || { hands: 0, vpip: 0, pfr: 0, tbOpp: 0, tb: 0, postAggr: 0, postPass: 0, net: 0, buyins: 0 };
  let errors = 0;
  for (let h = 0; h < hands; h++) {
    // 자리 섞기 효과: 스택 리셋으로 깊이 일정하게
    for (const p of g.players) if (p.stack < 5000 || p.stack > 20000) { p.invested += 10000 - p.stack; p.stack = 10000; }
    if (!g.startHand()) break;
    let guard = 0;
    while (!g.handOver) {
      if (++guard > 500) { errors++; break; }
      if (g.runoutPending) { g.dealNextStreet(); continue; }
      const p = g.players[g.toAct];
      const d = H.Strategy.decide(g, p, { iters });
      g.act(p.id, d.type, d.amount);
    }
    for (const p of g.players) {
      if (!p.inHand) continue;
      const s = st[p.profile];
      s.hands++;
      s.net += p.net;
      const pre = g.actions.filter((a) => a.pid === p.id && a.street === 'preflop' && a.type !== 'post');
      if (pre.some((a) => a.type === 'call' || a.isRaise)) s.vpip++;
      if (pre.some((a) => a.isRaise)) s.pfr++;
      if (pre.some((a) => a.raisesBefore === 1)) { s.tbOpp++; if (pre.some((a) => a.raisesBefore === 1 && a.isRaise)) s.tb++; }
      for (const a of g.actions) if (a.pid === p.id && a.street !== 'preflop') { if (a.isRaise) s.postAggr++; else if (a.type === 'call') s.postPass++; }
    }
  }
  return { st, errors };
}

if (require.main === module) {
  const n = +process.argv[2] || 3000;
  const t0 = Date.now();
  const table = process.argv[3] ? process.argv[3].split(',') : undefined;   // 예: gto,gto,gto,lag,lag,lag
  const { st, errors } = measure(n, 80, table);
  const pc = (a, b) => (b ? ((a / b) * 100).toFixed(1).padStart(5) + '%' : '    -');
  console.log('성향      핸드   VPIP    PFR   3벳   AF(벳/콜)  BB/100');
  for (const [k, s] of Object.entries(st)) {
    console.log(`${k.padEnd(8)} ${String(s.hands).padStart(5)} ${pc(s.vpip, s.hands)} ${pc(s.pfr, s.hands)} ${pc(s.tb, s.tbOpp)}   ${(s.postAggr / Math.max(1, s.postPass)).toFixed(2).padStart(5)}   ${((s.net / 100 / s.hands) * 100).toFixed(1).padStart(7)}`);
  }
  console.log(`에러 ${errors} · ${Date.now() - t0}ms`);
}
module.exports = { measure };
