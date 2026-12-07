/* 업무 모드 UI — 같은 엔진/봇/가이드를 스프레드시트 모양으로 표시
 * 단축키: F 반려(폴드) · C 승인(콜/체크) · R 증액(레이즈) · A 전액(올인) · H 검토 의견(힌트) · Space 다음 건
 *        ` 또는 Esc → 가짜 실적표로 즉시 전환 (게임 일시정지), 다시 누르면 복귀
 * work.html?room=ID → 같이 하기 방을 이 화면으로 플레이 (보스키는 화면만 바꾸고 게임은 멈추지 않음)
 */
(function () {
  'use strict';
  const H = window.Holdem;
  const St = H.Strategy, Rg = H.Ranges, Ev = H.Evaluator;
  const { RANKS } = H.Cards;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ROOM = new URLSearchParams(location.search).get('room');
  const multi = !!(ROOM && /^[A-Za-z0-9_-]{22}$/.test(ROOM) && H.RemoteSource);
  const STORE = 'holdemTrainer.settings.v1';
  const NAMES = ['나', '민준', '서연', '도윤', '지우', '하준', '서윤', '시우', '하은', '지호'];

  // 기본 화면과 같은 설정을 공유 (설정 변경은 기본 보기에서)
  function loadSettings() {
    const d = {
      numPlayers: 6, humanSeat: 0, players: NAMES.map((name) => ({ name, stack: 10000, profile: 'gto' })),
      sb: 50, bb: 100, ante: 0, bbAnte: false, mode: 'cash', levelHands: 10, autoRebuy: true, buttonSeat: -1,
      uiMode: 'practice', botDelay: 800, autoNext: false, nextDelay: 2500, showBotCards: false, eqIters: 600,
    };
    try { const s = JSON.parse(localStorage.getItem(STORE) || 'null'); if (s) return Object.assign(d, s); } catch (e) { /* 무시 */ }
    return d;
  }
  const S = loadSettings();

  let src = null, game = null;                       // 진행 소스(H.LocalSource / H.RemoteSource)와 그 엔진 상태
  let paused = false, panic = false, hiddenPause = false;  // 일시정지 사유 3가지 → 합쳐서 소스에 전달
  let adv = null, memoOpen = S.uiMode === 'guide', memoInfo = null;
  let view = 'sheet';
  const logs = [];
  const stats = { hands: 0, net: 0, pre: 0, preMatch: 0 };
  let countedHand = 0;

  const human = () => (src ? src.me() : null);       // 멀티: 관전 중이면 null
  const isMe = (p) => { const me = human(); return !!me && me.id === p.id; };
  const fmt = (x) => Math.round(x).toLocaleString();
  const myTurn = () => !!(src && src.isMyTurn());
  const code = (c) => RANKS[c >> 2] + 'shdc'[c & 3];          // 예: As, Td — 품목 코드처럼 보이게
  const STAGE = { preflop: '1차 검토', flop: '2차 검토', turn: '3차 검토', river: '최종 검토', showdown: '마감' };
  const ACT = { fold: '반려', check: '보류', call: '승인', bet: '증액', raise: '증액', allin: '전액' };

  // 멀티에서는 내 화면 사정으로 모두의 게임을 멈추지 않는다
  const syncPause = () => { if (!multi) src.setPaused(paused || panic || hiddenPause); };
  function log(text, cls) { logs.push({ text, cls }); if (logs.length > 800) logs.shift(); if (view === 'log') renderBody(); }

  /* ───── 게임 진행 ───── */
  function newGame() {
    const n = S.numPlayers;
    const hs = S.humanSeat < n ? S.humanSeat : 0;
    const players = [];
    for (let i = 0; i < n; i++) {
      const pc = S.players[i] || { name: NAMES[i], stack: 10000 };
      players.push({ name: pc.name, stack: Math.max(1, +pc.stack || 10000), isHuman: i === hs, profile: pc.profile || 'gto' });
    }
    src = new H.LocalSource({
      game: { players, sb: +S.sb, bb: +S.bb, ante: +S.ante, bbAnte: !!S.bbAnte, mode: S.mode, levelHands: +S.levelHands || 10, autoRebuy: !!S.autoRebuy, buttonSeat: +S.buttonSeat },
      botDelay: +S.botDelay, botIters: 400, runoutDelay: 700,
      autoNext: !!S.autoNext, nextDelay: +S.nextDelay, resumeDelay: +S.nextDelay,
      autoRebuyHuman: true,   // 업무 모드는 칩이 바닥나면 자동 리바이
    });
    game = src.game;
    src.on(onEvent);
    src.start();
  }
  // 멀티: 같이 하기 방에 연결 (?room=ID)
  function connectRoom() {
    src = H.RemoteSource.connect(ROOM);
    game = src.game;
    src.on(onEvent);
    src.on((ev) => {
      if (ev.type === 'serverError' && ev.ref !== 'act') $('wStatus').textContent = '오류: ' + H.Net.errorText(ev.code);
      if (ev.type === 'kicked' || ev.type === 'roomClosed' || ev.type === 'roomLeft') location.href = 'index.html?multi=1';
      if (ev.type === 'conn' && ev.status !== 'open') $('wStatus').textContent = '네트워크 연결 중…';
    });
  }
  function startNext() { if (!multi || src.isHost()) src.next(); }
  function onHandOver() {
    const me = human();
    if (me && me.inHand && countedHand !== game.handNo) { countedHand = game.handNo; stats.hands++; stats.net += me.net; }
    render();
  }
  function onTurn(p) {
    adv = St.advise(game, p, { iters: +S.eqIters || 600 });
    memoInfo = memoOpen ? H.Guide.analyze(game, p, { iters: +S.eqIters || 600, advice: adv }) : null;
    const L = adv.L;
    $('wAmt').value = Math.max(L.minTo, Math.min(L.maxTo, memoOpen ? adv.raiseTo : (game.street === 'preflop' ? (game.currentBet <= game.bb ? 2.5 * game.bb : game.currentBet * 3) : Math.round(game.pot() * 0.66))));
    render();
  }
  function humanAct(type, amount) {
    if (!myTurn() || paused || panic) return;
    const me = human();
    const L = game.legal(me);
    if (type === 'raise' && amount >= L.maxTo) type = 'allin';
    if (adv && game.street === 'preflop') {
      stats.pre++;
      const kind = type === 'fold' ? (L.toCall ? 'fold' : 'call') : (type === 'raise' || (type === 'allin' && L.canRaise)) ? 'raise' : 'call';
      const fq = kind === 'raise' ? adv.pRaise : kind === 'call' ? (L.toCall ? adv.pCall : adv.pCall + adv.pFold) : adv.pFold;
      if (fq >= 0.1) stats.preMatch++;
      else log(`  검토: 기준표와 상이 (${Rg.handClass(me.cards[0], me.cards[1])} @ ${me.posLabel})`, 'n');
    }
    src.act(type, amount);
  }

  function onEvent(ev, g) {
    switch (ev.type) {
      // 진행 소스 이벤트
      case 'newHand': adv = null; memoInfo = null; break;
      case 'render': render(); break;
      case 'turn': onTurn(ev.player); break;
      case 'handOver': onHandOver(); break;
      case 'actError': $('wStatus').textContent = '오류: ' + ev.error.message; break;
      // 엔진 이벤트 → 로그
      case 'handStart': log(`#${g.handNo} 건 접수 — 기준 ${g.players[g.button].name}`, 'h'); break;
      case 'action': {
        const r = ev.rec;
        if (r.type === 'post') break;
        const t = r.allIn ? '전액' : ACT[r.type];
        log(`${ev.player.name}(${ev.player.posLabel}) ${t}${r.to ? ' ' + fmt(r.to) : ''}`);
        break;
      }
      case 'street': log(`${STAGE[ev.street]}: ${ev.board.map(code).join(' ')}`, 'h'); break;
      case 'handEnd':
        for (const pot of ev.result.pots) log(`  → ${pot.winners.map((id) => g.players[id].name).join(', ')} ${fmt(pot.amount)} 정산${pot.handName ? ' (' + pot.handName + ')' : ''}`, 'n');
        break;
    }
  }

  /* ───── 렌더 ───── */
  function render() {
    if (!game) return;
    renderBody();
    renderRibbon();
    renderMemo();
  }

  function renderBody() {
    const box = document.querySelector('#real .sheet-scroll');
    if (view === 'log') {
      box.innerHTML = `<div class="logbox">${logs.slice(-300).map((l) => `<div class="${l.cls || ''}">${esc(l.text)}</div>`).join('')}</div>`;
      box.scrollTop = box.scrollHeight;
      return;
    }
    if (view === 'sum') {
      const me = human();
      if (!me) { box.innerHTML = sheetTable(['항목', '값'], [[{ v: '관전 중' }, { v: '' }]], 20); return; }
      const rows = [
        ['처리 건수', stats.hands], ['누적 손익', (stats.net >= 0 ? '+' : '') + fmt(stats.net)],
        ['손익 (BB)', (stats.net / game.bb).toFixed(1)], ['기준표 일치율', stats.pre ? Math.round((stats.preMatch / stats.pre) * 100) + '%' : '-'],
        ['현재 잔액', fmt(me.stack)], ['단위', `${fmt(game.sb)} / ${fmt(game.bb)}`],
      ];
      box.innerHTML = sheetTable(['항목', '값'], rows.map((r) => [{ v: r[0] }, { v: r[1], cls: 'num' }]), 20);
      return;
    }
    const me = human();
    const showdown = game.handOver && game.result && game.result.type === 'showdown';
    const winners = new Set();
    if (game.handOver && game.result) for (const pt of game.result.pots) pt.winners.forEach((id) => winners.add(id));
    const rows = [];
    rows.push([{ v: `건번호 #${game.handNo}`, cls: 'title' }, { v: STAGE[game.handOver ? 'showdown' : game.street] || '' }, {}, {}, {}, {}, {}]);
    rows.push([{ v: '담당자' }, { v: '구분' }, { v: '잔액' }, { v: '집행액' }, { v: '처리' }, { v: '코드' }, { v: '비고' }].map((c) => Object.assign(c, { hdr: true })));
    rows._hdr = 1;
    const meta = [];
    for (const p of game.players) {
      const faceUp = p.cards.length && (isMe(p) || p.shown || (S.showBotCards && !multi && p.inHand));
      const cards = !p.inHand ? '' : p.folded && !isMe(p) ? '-' : faceUp ? p.cards.map(code).join(' ') : '****';
      let note = '';
      if (p.out) note = '종료';
      else if (!game.handOver && game.toAct === p.id && !game.runoutPending) note = isMe(p) ? '◀ 결재 대기' : '처리중…';
      else if (game.handOver && p.inHand && p.net) note = (p.net > 0 ? '+' : '') + fmt(p.net);
      if (p.id === game.button) note = (note ? note + ' · ' : '') + '기준';
      if (showdown && p.shown) note += ` (${p.handName})`;
      const la = p.lastAction;
      rows.push([
        { v: p.name }, { v: (p.inHand ? p.posLabel : '') + (!p.isHuman && p.profile && p.profile !== 'gto' ? ` · ${St.PROFILES[p.profile].short}` : '') }, { v: fmt(p.stack), cls: 'num' }, { v: p.bet ? fmt(p.bet) : '', cls: 'num' },
        { v: la && p.inHand ? (la.type === 'allin' ? '전액' : ACT[la.type]) + (la.type === 'bet' || la.type === 'raise' ? ' ' + fmt(la.to) : '') : '' },
        { v: cards, cls: 'code' + (isMe(p) ? ' hl' : '') }, { v: note, cls: game.handOver && p.net > 0 ? 'pos' : game.handOver && p.net < 0 ? 'neg' : '' },
      ]);
      meta.push(isMe(p) ? 'me' : winners.has(p.id) ? 'win' : !game.handOver && game.toAct === p.id ? 'cur' : p.inHand && p.folded ? 'fold' : '');
    }
    rows.push([{}, {}, {}, {}, {}, {}, {}]);
    const board = game.board.map(code).join(' ');
    rows.push([{ v: '공통 코드' }, { v: board || '—', cls: 'code hl' }, {}, {}, {}, {}, {}]);
    const pot = game.handOver ? game.result.pots.reduce((s, p) => s + p.amount, 0) : game.pot();
    rows.push([{ v: '합계' }, { v: fmt(pot), cls: 'num' }, {}, {}, {}, {}, {}]);
    if (myTurn()) {
      const L = game.legal(me);
      rows.push([{ v: '결재 금액' }, { v: L.toCall ? fmt(L.toCall) : '0 (보류 가능)', cls: 'num' }, {}, {}, {}, {}, {}]);
    }
    box.innerHTML = sheetTable(null, rows, 32, meta);
  }

  // 일반 시트처럼 열머리(A,B,C…)와 행번호를 붙임
  function sheetTable(header, rows, minRows, meta) {
    const cols = Math.max(9, rows[0] ? rows[0].length + 2 : 9);
    const widths = [140, 110, 100, 90, 110, 110, 180, 90, 90, 90];
    let h = '<thead><tr><th class="rn"></th>';
    for (let c = 0; c < cols; c++) h += `<th style="width:${widths[c] || 90}px">${String.fromCharCode(65 + c)}</th>`;
    h += '</tr></thead><tbody>';
    const all = header ? [header.map((v) => ({ v, hdr: true }))].concat(rows) : rows;
    const total = Math.max(minRows, all.length + 4);
    for (let r = 0; r < total; r++) {
      const row = all[r] || [];
      const playerIdx = header ? -1 : r - 2;
      const m = meta && playerIdx >= 0 && playerIdx < meta.length ? meta[playerIdx] : '';
      const isHdr = row.length && row[0].hdr;
      h += `<tr class="${m}${isHdr ? ' hdr' : ''}"><th class="rn">${r + 1}</th>`;
      for (let c = 0; c < cols; c++) {
        const cell = row[c] || {};
        const sel = m === 'me' && c === 5 ? ' sel' : '';
        h += `<td class="${cell.cls || ''}${sel}">${cell.v != null ? esc(cell.v) : ''}</td>`;
      }
      h += '</tr>';
    }
    return `<table class="sheet">${h}</tbody></table>`;
  }

  function renderRibbon() {
    const mine = myTurn() && (multi || !paused);
    const over = game.handOver;
    const me = human();
    for (const id of ['wFold', 'wCall', 'wRaise', 'wAllin', 'wAmt']) $(id).disabled = !mine;
    $('wNext').disabled = !over || game.gameOver || (multi && !(src.isHost() && src.state && src.state.room.status === 'playing'));
    $('wPause').classList.toggle('hidden', multi);
    let formula = '';
    if (mine) {
      const L = game.legal(me);
      $('wFold').disabled = L.toCall === 0;
      $('wCall').textContent = L.toCall ? `✓ 승인 ${fmt(L.toCall)}` : '✓ 보류';
      $('wRaise').disabled = $('wAmt').disabled = !L.canRaise;
      $('wAmt').min = L.minTo; $('wAmt').max = L.maxTo;
      const presets = game.street === 'preflop'
        ? (game.currentBet <= game.bb ? [['2.5', 2.5 * game.bb], ['3', 3 * game.bb]] : [['×3', game.currentBet * 3], ['×4', game.currentBet * 4]])
        : [['33%', game.pot() * 0.33], ['66%', game.pot() * 0.66], ['100%', game.pot()]].map(([l, v]) => [l, game.currentBet ? game.currentBet + v : v]);
      $('wPresets').innerHTML = L.canRaise ? presets.map(([l, v]) => `<button data-v="${Math.round(Math.max(L.minTo, Math.min(L.maxTo, v)))}">${l}</button>`).join('') : '';
      formula = `=결재대기(합계 ${fmt(game.pot())}, 요청 ${fmt(L.toCall)}, 잔액 ${fmt(me.stack)})`;
    } else {
      $('wCall').textContent = '✓ 승인';
      $('wPresets').innerHTML = '';
      if (over) formula = '=정산완료()';
      else if (game.runoutPending) formula = '=자동집계()';
      else { const p = game.players[game.toAct]; formula = p ? `=처리중("${p.name}")` : ''; }
    }
    $('wFormula').textContent = formula;
    $('wCellRef').textContent = me ? 'F' + (3 + me.id) : 'A1';
    $('wPause').textContent = paused ? '▶' : '⏸';
    const waiting = multi && src.state && src.state.room.status === 'waiting';
    $('wStatus').textContent = waiting ? '대기 (방장이 시작하면 진행)' : (multi ? src.paused : paused) ? '일시정지' : mine ? '입력' : over ? '준비' : '계산 중…';
    $('wAgg').textContent = `평균: ${fmt(game.bb)}  개수: ${game.players.filter((p) => p.inHand).length}  합계: ${me ? fmt(me.stack) : '-'}`;
  }

  function renderMemo() {
    const pane = $('wMemoPane');
    pane.classList.toggle('hidden', !memoOpen);
    if (!memoOpen) return;
    if (!myTurn()) { pane.innerHTML = '<h4>검토 의견</h4><div class="who">결재 차례가 되면 의견이 표시됩니다.</div>'; return; }
    if (!memoInfo) memoInfo = H.Guide.analyze(game, human(), { iters: +S.eqIters || 600, advice: adv });
    const g = memoInfo;
    const flat = [];
    for (const sec of g.sections) for (const it of sec.items) if (it.value && sec.title !== '상대 추정 레인지') flat.push([it.label, it.value]);
    pane.innerHTML = `<h4>검토 의견</h4><div class="who">검토자 · 방금</div>
      <div class="rec">${esc(g.headline.replace('추천', '권고').replace(/레이즈|벳/g, '증액').replace('콜', '승인').replace('폴드', '반려').replace('체크', '보류').replace('올인', '전액'))}</div>
      <ul>${g.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
      <table>${flat.map(([a, b]) => `<tr><td>${esc(a)}</td><td>${esc(b)}</td></tr>`).join('')}</table>`;
  }

  /* ───── 보스키: 가짜 실적표 ───── */
  function buildDecoy() {
    const teams = ['서울1팀', '서울2팀', '경기팀', '부산팀', '대구팀', '광주팀', '대전팀', '온라인', '해외영업', '기타'];
    const rnd = (a, b) => Math.round(a + Math.random() * (b - a));
    const rows = [[{ v: '2026년 4분기 지역별 실적 취합', cls: 'title' }]];
    rows.push(['구분', '10월', '11월', '12월', '분기 합계', '목표', '달성률', '전년 동기', '증감'].map((v) => ({ v, hdr: true })));
    let tot = [0, 0, 0, 0, 0, 0];
    for (const t of teams) {
      const m = [rnd(800, 4200), rnd(800, 4200), rnd(800, 4200)].map((x) => x * 10000);
      const sum = m[0] + m[1] + m[2];
      const goal = Math.round((sum * (0.85 + Math.random() * 0.3)) / 1e6) * 1e6;
      const prev = Math.round(sum * (0.8 + Math.random() * 0.35));
      tot = [tot[0] + m[0], tot[1] + m[1], tot[2] + m[2], tot[3] + sum, tot[4] + goal, tot[5] + prev];
      rows.push([{ v: t }, ...m.map((x) => ({ v: fmt(x), cls: 'num' })), { v: fmt(sum), cls: 'num' }, { v: fmt(goal), cls: 'num' },
        { v: ((sum / goal) * 100).toFixed(1) + '%', cls: 'num ' + (sum >= goal ? 'pos' : 'neg') }, { v: fmt(prev), cls: 'num' },
        { v: (((sum - prev) / prev) * 100).toFixed(1) + '%', cls: 'num ' + (sum >= prev ? 'pos' : 'neg') }]);
    }
    rows.push([{ v: '합계', cls: 'hl' }, ...tot.slice(0, 5).map((x) => ({ v: fmt(x), cls: 'num hl' })), { v: ((tot[3] / tot[4]) * 100).toFixed(1) + '%', cls: 'num hl' }, { v: fmt(tot[5]), cls: 'num hl' }, { v: (((tot[3] - tot[5]) / tot[5]) * 100).toFixed(1) + '%', cls: 'num hl' }]);
    rows.push([]);
    rows.push([{ v: '※ 12월 실적은 가마감 기준 (12/20 확정 예정)', cls: 'muted' }]);
    rows.push([{ v: '※ 온라인 채널 반품분 차감 전 금액', cls: 'muted' }]);
    const tbl = sheetTable(null, rows, 40).replace('<table class="sheet">', '<table class="sheet" id="decoySheet">');
    $('decoySheet').outerHTML = tbl;
  }
  function togglePanic() {
    panic = !panic;
    $('real').classList.toggle('hidden', panic);
    $('decoy').classList.toggle('hidden', !panic);
    $('wTabs').firstElementChild.textContent = panic ? '4분기 실적' : '현황';
    syncPause();
    if (panic) $('wStatus').textContent = '준비';
    else render();
  }

  /* ───── 바인딩 ───── */
  $('wFold').onclick = () => humanAct('fold');
  $('wCall').onclick = () => humanAct(game.legal(human()).toCall ? 'call' : 'check');
  $('wRaise').onclick = () => humanAct('raise', +$('wAmt').value);
  $('wAllin').onclick = () => humanAct('allin');
  $('wNext').onclick = () => { if (game.handOver) startNext(); };
  $('wPause').onclick = () => { paused = !paused; syncPause(); render(); };
  $('wMemo').onclick = () => { memoOpen = !memoOpen; memoInfo = null; render(); };
  $('wPresets').onclick = (e) => { if (e.target.dataset.v) $('wAmt').value = e.target.dataset.v; };
  $('wAmt').onkeydown = (e) => { if (e.key === 'Enter') humanAct('raise', +e.target.value); };
  $('wTabs').onclick = (e) => {
    const t = e.target.dataset.t;
    if (!t || panic) return;
    view = t;
    document.querySelectorAll('#wTabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    renderBody();
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === '`' || e.key === 'Escape') { e.preventDefault(); togglePanic(); return; }
    if (panic || e.target.tagName === 'INPUT') return;
    const k = e.key.toLowerCase();
    if ((k === ' ' || k === 'n') && game.handOver) { e.preventDefault(); startNext(); return; }
    if (!myTurn()) return;
    const L = game.legal(human());   // myTurn() 이면 human() 은 항상 있음
    if (k === 'f' && L.toCall) humanAct('fold');
    else if (k === 'c' || k === 'x') humanAct(L.toCall ? 'call' : 'check');
    else if (k === 'r' && L.canRaise) humanAct('raise', +$('wAmt').value);
    else if (k === 'a') humanAct('allin');
    else if (k === 'h') { memoOpen = !memoOpen; memoInfo = null; render(); }
  });
  // 다른 창으로 전환하면 봇 진행 멈춤
  document.addEventListener('visibilitychange', () => {
    hiddenPause = document.hidden;
    syncPause();
  });

  buildDecoy();
  if (multi) connectRoom();
  else newGame();
})();
