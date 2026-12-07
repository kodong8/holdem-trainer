/* UI 컨트롤러: 게임 루프 · 렌더링 · 가이드 · 설정 · 차트 · 통계 */
(function () {
  'use strict';
  const H = window.Holdem;
  const { RANKS, SUITS, SUIT_SYMBOL } = H.Cards;
  const St = H.Strategy, Rg = H.Ranges, Ev = H.Evaluator;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const STORE = 'holdemTrainer.settings.v1';
  const BOT_NAMES = ['나', '민준', '서연', '도윤', '지우', '하준', '서윤', '시우', '하은', '지호'];

  /* ───────── 설정 ───────── */
  function defaultSettings() {
    return {
      numPlayers: 6, humanSeat: 0,
      players: BOT_NAMES.map((name) => ({ name, stack: 10000, profile: 'gto' })),
      sb: 50, bb: 100, ante: 0, bbAnte: false, mode: 'cash', levelHands: 10, autoRebuy: true, buttonSeat: -1,
      uiMode: 'practice', botDelay: 800, actionTimer: 0, autoNext: false, nextDelay: 2500,
      showBotCards: false, unitBB: false, fourColor: true, eqIters: 600,
    };
  }
  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (s) {
        const d = defaultSettings();
        const m = Object.assign(d, s);
        while (m.players.length < 10) m.players.push(d.players[m.players.length]);
        return m;
      }
    } catch (e) { /* 무시 */ }
    return defaultSettings();
  }
  const saveSettings = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* 무시 */ } };
  let S = loadSettings();

  /* ───────── 상태 ───────── */
  let src = null;   // 게임 진행 소스 (H.LocalSource / H.RemoteSource) — 진행·봇·타이머·일시정지
  let game = null;  // src.game (읽기 전용으로 사용)
  let multi = false; // 사람과 같이 하는 중 (RemoteSource)
  let humanAdvice = null, guideInfo = null, hintRevealed = false;
  let raiseVal = 0;
  let stats = null;
  let handLogs = {};
  let recentReads = [];
  let curHandFlags = null;
  let oppStats = {}, oppCountedHand = 0;

  // "나" = 소스가 알려주는 내 좌석 (멀티에서는 사람이 여럿이라 isHuman 으로 판단하면 안 됨)
  const human = () => (src ? src.me() : null);
  const isMe = (p) => { const me = human(); return !!me && p.id === me.id; };
  const showBots = () => !!S.showBotCards && !multi;   // 멀티에서는 봇 카드 공개 불가
  const fmt = (x) => {
    if (x == null) return '';
    if (S.unitBB && game) { const v = x / game.bb; return (Math.round(v * 10) / 10).toLocaleString() + 'BB'; }
    return Math.round(x).toLocaleString();
  };
  const isMyTurn = () => {
    const me = human();
    return !!(game && me && !game.handOver && !game.runoutPending && game.toAct === me.id);
  };

  /* ───────── 카드 HTML ───────── */
  function cardHTML(c, extra) {
    if (c == null) return `<div class="card slot"></div>`;
    if (c === 'back') return `<div class="card back"></div>`;
    const r = RANKS[c >> 2], s = SUITS[c & 3];
    return `<div class="card ${s} ${extra || ''}"><span>${r === 'T' ? '10' : r}</span><span class="s">${SUIT_SYMBOL[s]}</span></div>`;
  }
  function miniCard(c) {
    const r = RANKS[c >> 2], s = SUITS[c & 3];
    return `<span class="mini-card ${s}">${r === 'T' ? '10' : r}${SUIT_SYMBOL[s]}</span>`;
  }
  const cardsText = (cs) => cs.map((c) => (RANKS[c >> 2] === 'T' ? '10' : RANKS[c >> 2]) + SUIT_SYMBOL[SUITS[c & 3]]).join(' ');

  /* ───────── 게임 시작 ───────── */
  // 소스 연결: 세션 통계·로그를 초기화하고 이벤트를 받기 시작
  function attachSource(s, opts = {}) {
    if (src) src.stop();
    src = s;
    game = src.game;
    multi = !!opts.multi;
    document.body.classList.toggle('multi', multi);
    src.on(onEvent);
    stats = { hands: 0, netBB: 0, net: 0, vpip: 0, pfr: 0, tbOpp: 0, tb: 0, sawFlop: 0, wtsd: 0, wsd: 0, pre: 0, preMatch: 0, post: 0, postMatch: 0, mistakes: [] };
    handLogs = {};
    recentReads = [];
    oppStats = {}; oppCountedHand = 0;
    humanAdvice = null; guideInfo = null; hintRevealed = false; curHandFlags = null;
    $('log').innerHTML = '';
    $('btnPause').textContent = '일시정지';
    document.body.classList.toggle('four', !!S.fourColor);
    $('banner').classList.add('hidden');
  }

  function newGame() {
    const n = S.numPlayers;
    if (S.humanSeat >= n) S.humanSeat = 0;
    const players = [];
    for (let i = 0; i < n; i++) {
      const pc = S.players[i];
      players.push({ name: pc.name || BOT_NAMES[i] || '봇' + i, stack: Math.max(1, +pc.stack || 10000), isHuman: i === S.humanSeat, profile: pc.profile || 'gto' });
    }
    const local = new H.LocalSource({
      game: {
        players, sb: +S.sb, bb: +S.bb, ante: +S.ante, bbAnte: !!S.bbAnte, mode: S.mode,
        levelHands: +S.levelHands || 10, autoRebuy: !!S.autoRebuy, buttonSeat: +S.buttonSeat,
      },
      botDelay: +S.botDelay, botIters: Math.min(+S.eqIters || 500, 500), runoutDelay: 1000,
      autoNext: !!S.autoNext, nextDelay: +S.nextDelay, resumeDelay: 600, actionTimer: +S.actionTimer,
    });
    attachSource(local, { multi: false });
    logLine(0, 'log-hand', `새 게임 — ${n}인 · ${S.mode === 'cash' ? '캐시' : '토너먼트'} · 블라인드 ${S.sb}/${S.bb}${+S.ante ? ' · 앤티 ' + S.ante : ''}`);
    src.start();
  }

  function startNext() {
    $('banner').classList.add('hidden');
    src.next();
  }

  // 새 핸드 시작 시 핸드별 UI 상태 초기화
  function onNewHand() {
    const me = human();
    humanAdvice = null; guideInfo = null; hintRevealed = false; recentReads = [];
    curHandFlags = { inHand: me && me.inHand };
  }

  /* ───────── 사람 차례 ───────── */
  function beginHumanTurn(p) {
    humanAdvice = St.advise(game, p, { iters: +S.eqIters || 600 });
    hintRevealed = S.uiMode === 'guide';
    guideInfo = null;
    if (hintRevealed) {
      guideInfo = H.Guide.analyze(game, p, { iters: +S.eqIters || 600, advice: humanAdvice });
      showTab('guide');
    }
    const L = humanAdvice.L;
    if (S.uiMode === 'guide') raiseVal = humanAdvice.raiseTo;
    else if (game.street === 'preflop') raiseVal = game.currentBet <= game.bb ? Math.round(2.5 * game.bb) : game.currentBet * 3;
    else raiseVal = game.currentBet === 0 ? Math.round(game.pot() * 0.66) : game.currentBet * 3;
    raiseVal = Math.max(L.minTo, Math.min(L.maxTo, raiseVal || L.minTo));
    render();
  }

  function humanAction(type, amount) {
    if (!isMyTurn() || src.paused) return;
    const p = human();
    const L = game.legal(p);
    if (type === 'raise' && amount >= L.maxTo) type = 'allin';
    const cm = humanAdvice ? gradeAction(p, humanAdvice, type, L) : undefined;
    src.act(type, amount, { cm });
  }

  // 내 액션이 가이드(차트)와 맞는지 평가
  function gradeAction(p, adv, type, L) {
    let kind;
    if (type === 'fold') kind = L.toCall === 0 ? 'call' : 'fold';
    else if (type === 'check' || type === 'call') kind = 'call';
    else if (type === 'allin') kind = L.maxTo > game.currentBet && L.canRaise ? 'raise' : 'call';
    else kind = 'raise';
    const fq = kind === 'raise' ? adv.pRaise : kind === 'call' ? (L.toCall === 0 ? adv.pCall + adv.pFold : adv.pCall) : adv.pFold;
    const recTxt = recText(adv, L);
    const kindKo = { raise: L.isBet ? '벳/레이즈' : '레이즈', call: L.toCall ? '콜' : '체크', fold: '폴드' }[kind];
    const hand = Rg.handClass(p.cards[0], p.cards[1]);
    if (game.street === 'preflop') {
      stats.pre++;
      if (fq >= 0.1) { stats.preMatch++; logLine(game.handNo, 'log-note log-good', `✓ 차트 일치 (${kindKo} ${Math.round(fq * 100)}%)`); }
      else {
        logLine(game.handNo, 'log-note log-bad', `✗ 차트와 다름 — ${hand} @ ${p.posLabel}: 권장 ${recTxt}`);
        stats.mistakes.unshift({ handNo: game.handNo, street: '프리플랍', hand, pos: p.posLabel, did: kindKo, rec: recTxt, situation: adv.situation });
      }
    } else {
      stats.post++;
      if (fq >= 0.1) stats.postMatch++;
      else {
        logLine(game.handNo, 'log-note log-bad', `△ 가이드와 다름 — 권장 ${recTxt}${adv.eq != null ? ` (에쿼티 ${(adv.eq * 100).toFixed(0)}%${adv.potOdds ? `, 필요 ${(adv.potOdds * 100).toFixed(0)}%` : ''})` : ''}`);
        stats.mistakes.unshift({ handNo: game.handNo, street: { flop: '플랍', turn: '턴', river: '리버' }[game.street], hand, pos: p.posLabel, did: kindKo, rec: recTxt, situation: adv.situation });
      }
    }
    if (stats.mistakes.length > 30) stats.mistakes.pop();
    return fq >= 0.1;   // 차트(가이드) 일치 여부 — 멀티에서는 서버 통계로 전송
  }

  function recText(adv, L) {
    const parts = [];
    const pctS = (x) => Math.round(x * 100) + '%';
    if (adv.pRaise > 0.005) parts.push(`${adv.raiseTo >= L.maxTo ? '올인' : (L.isBet ? '벳 ' : '레이즈 ') + fmt(adv.raiseTo)} ${pctS(adv.pRaise)}`);
    if (L.toCall > 0) {
      if (adv.pCall > 0.005) parts.push(`콜 ${pctS(adv.pCall)}`);
      if (adv.pFold > 0.005) parts.push(`폴드 ${pctS(adv.pFold)}`);
    } else if (adv.pCall + adv.pFold > 0.005) parts.push(`체크 ${pctS(adv.pCall + adv.pFold)}`);
    return parts.join(' / ');
  }

  /* ───────── 핸드 종료 ───────── */
  function onHandOver() {
    const me = human();
    if (oppCountedHand !== game.handNo) {
      oppCountedHand = game.handNo;
      for (const p of game.players) {
        if (!p.inHand) continue;
        const o = (oppStats[p.id] = oppStats[p.id] || { hands: 0, vpip: 0, pfr: 0, aggr: 0, pass: 0 });
        const acts = game.actions.filter((a) => a.pid === p.id && a.type !== 'post');
        const pre = acts.filter((a) => a.street === 'preflop');
        o.hands++;
        if (pre.some((a) => a.type === 'call' || a.isRaise)) o.vpip++;
        if (pre.some((a) => a.isRaise)) o.pfr++;
        for (const a of acts) if (a.street !== 'preflop') { if (a.isRaise) o.aggr++; else if (a.type === 'call') o.pass++; }
      }
    }
    if (me && curHandFlags && curHandFlags.inHand && !curHandFlags.counted) {
      curHandFlags.counted = true;
      const acts = game.actions.filter((a) => a.pid === me.id);
      const pre = acts.filter((a) => a.street === 'preflop' && a.type !== 'post');
      stats.hands++;
      stats.net += me.net;
      stats.netBB += me.net / game.bb;
      if (pre.some((a) => a.type === 'call' || a.isRaise)) stats.vpip++;
      if (pre.some((a) => a.isRaise)) stats.pfr++;
      if (pre.some((a) => a.raisesBefore === 1)) { stats.tbOpp++; if (pre.some((a) => a.raisesBefore === 1 && a.isRaise)) stats.tb++; }
      const foldRec = acts.find((a) => a.type === 'fold');
      const sawFlop = game.board.length >= 3 && (!foldRec || foldRec.street !== 'preflop') && game.actions.some((a) => a.street !== 'preflop');
      if (sawFlop || (game.board.length >= 3 && !foldRec)) stats.sawFlop++;
      if (game.result.type === 'showdown' && me.shown) { stats.wtsd++; if (me.won > 0) stats.wsd++; }
    }
    render();
    renderHistory();
    renderStats();
  }

  /* ───────── 이벤트 → 로그 ───────── */
  function actionText(rec) {
    switch (rec.type) {
      case 'post': return rec.blind === 'ANTE' ? `앤티 ${fmt(rec.amount)}` : `${rec.blind} ${fmt(rec.amount)} 포스트`;
      case 'fold': return '폴드';
      case 'check': return '체크';
      case 'call': return rec.allIn ? `콜 ${fmt(rec.amount)} (올인)` : `콜 ${fmt(rec.amount)}`;
      case 'bet': return rec.allIn ? `올인 벳 ${fmt(rec.to)}` : `벳 ${fmt(rec.to)}`;
      case 'raise': return rec.allIn ? `올인 ${fmt(rec.to)}` : `레이즈 → ${fmt(rec.to)}`;
    }
    return rec.type;
  }
  const STREET_KO = { preflop: '프리플랍', flop: '플랍', turn: '턴', river: '리버', showdown: '쇼다운' };

  function onEvent(ev, g) {
    const hn = g.handNo;
    switch (ev.type) {
      // 진행 소스 이벤트
      case 'newHand': onNewHand(); break;
      case 'render': render(); break;
      case 'turn': beginHumanTurn(ev.player); break;
      case 'handOver': onHandOver(); break;
      case 'tick': renderStatus(); break;
      case 'timeout': humanAction(ev.action); break;
      case 'actError': console.error(ev.error); $('statusText').textContent = '⚠ ' + ev.error.message; break;
      case 'seat': if (seatText(ev)) logLine(hn, 'log-note', seatText(ev)); break;
      // 엔진 이벤트 → 로그
      case 'handStart': {
        const me = human();
        logLine(hn, 'log-hand', `핸드 #${hn} · 버튼 ${g.players[g.button].name} · ${fmt(g.sb)}/${fmt(g.bb)}${g.ante ? ' 앤티 ' + fmt(g.ante) : ''}`);
        if (me && me.inHand) logLine(hn, 'log-me', `내 카드: ${cardsText(me.cards)} (${Rg.handClass(me.cards[0], me.cards[1])}) · ${me.posLabel}`);
        break;
      }
      case 'action': {
        const p = ev.player, rec = ev.rec;
        if (rec.type === 'post' && rec.blind === 'ANTE' && !g.cfg.bbAnte) break;
        logLine(hn, isMe(p) ? 'log-me' : '', `${p.name}(${p.posLabel}) ${actionText(rec)}`);
        if (!isMe(p) && rec.type !== 'post' && rec.type !== 'fold') {
          const read = readOf(g, p, rec);
          if (read) {
            recentReads.unshift({ who: `${p.name}(${p.posLabel})`, act: actionText(rec), read });
            if (recentReads.length > 6) recentReads.pop();
            if (S.uiMode === 'guide') logLine(hn, 'log-note', '↳ ' + read);
          }
        }
        break;
      }
      case 'street':
        logLine(hn, 'log-street', `── ${STREET_KO[ev.street]}: ${cardsText(ev.board)}  (팟 ${fmt(g.pot())})`);
        break;
      case 'runout': logLine(hn, 'log-note', '올인 — 남은 보드를 끝까지 오픈합니다'); break;
      case 'refund': logLine(hn, 'log-note', `${g.players[ev.pid].name}에게 콜되지 않은 ${fmt(ev.amount)} 반환`); break;
      case 'handEnd': {
        for (const p of g.players) if (p.shown) logLine(hn, '', `${p.name}: ${cardsText(p.cards)} — ${p.handName}`);
        for (const pot of ev.result.pots) {
          const names = pot.winners.map((id) => g.players[id].name).join(', ');
          logLine(hn, 'log-win', `🏆 ${names} ${fmt(pot.amount)} 획득${pot.handName ? ' (' + pot.handName + ')' : ''}${ev.result.pots.length > 1 ? (pot.index === 0 ? ' [메인팟]' : ` [사이드팟 ${pot.index}]`) : ''}`);
        }
        break;
      }
      case 'level': logLine(hn, 'log-win', `⬆ 블라인드 레벨 ${ev.level + 1}: ${ev.sb}/${ev.bb}${ev.ante ? ' 앤티 ' + ev.ante : ''}`); break;
      case 'eliminated': logLine(hn, 'log-bad', `${ev.player.name} 탈락${ev.place ? ` (${ev.place}위)` : ''}`); break;
      case 'rebuy': logLine(hn, 'log-note', `${ev.player.name} 리바이 +${fmt(ev.amount)}`); break;
      case 'gameOver': logLine(hn, 'log-win', `🏁 게임 종료 — 우승: ${ev.winner.name}`); break;
    }
  }

  // 멀티: 좌석 변화(입장·자리 비움·봇 대체 등)를 로그 한 줄로
  function seatText(ev) {
    const who = ev.nickname || `${ev.seat + 1}번 좌석`;
    return {
      sat: `${who} 착석`, left: `${who} 자리에서 일어남`, away: `${who} 연결 끊김 (자리 비움)`, leaving: `${who} 나가는 중`,
      replaced: `${ev.seat + 1}번 좌석: 봇이 대신 플레이`, returning: `${who} 다시 접속 (다음 핸드부터 복귀)`, returned: `${who} 복귀`,
      takeover: `${who} ${ev.seat + 1}번 좌석 넘겨받기 대기`, tookOver: `${who} ${ev.seat + 1}번 좌석에 합류`,
    }[ev.change] || '';
  }

  // 봇 액션을 초보자용 한 줄 해설로
  function readOf(g, p, rec) {
    if (rec.street === 'preflop') {
      const est = St.estimateRange(g, p);
      return `${p.name}의 추정 레인지: ${est.desc} — 전체 핸드의 약 ${est.pct.toFixed(0)}%`;
    }
    if (rec.isRaise) return `${p.name}가 ${rec.type === 'bet' ? '벳' : '레이즈'} → 강한 핸드나 드로우 비중이 커짐 (블러프 일부 포함)`;
    if (rec.type === 'call') return `${p.name} 콜 → 중간 강도 핸드나 드로우가 많음 (아주 강하면 레이즈했을 가능성)`;
    if (rec.type === 'check') return `${p.name} 체크 → 약하거나 중간 핸드 비중이 큼`;
    return '';
  }

  function logLine(hn, cls, text) {
    (handLogs[hn] = handLogs[hn] || []).push({ cls, text });
    const el = document.createElement('div');
    el.className = 'log-line ' + (cls || '');
    el.textContent = text;
    const box = $('log');
    box.appendChild(el);
    while (box.childNodes.length > 600) box.removeChild(box.firstChild);
    const body = $('tab-log');
    body.scrollTop = body.scrollHeight;
  }

  /* ───────── 렌더링 ───────── */
  function render() {
    if (!game) return;
    renderTop();
    renderTable();
    renderActionBar();
    renderGuide();
  }

  function renderTop() {
    const lvl = game.cfg.mode === 'tournament' ? ` · 레벨 <b>${game.level + 1}</b> (다음 상승까지 ${game.cfg.levelHands - ((game.handNo - 1) % game.cfg.levelHands)}핸드)` : '';
    if (!game.handNo) { $('topInfo').innerHTML = ''; } else $('topInfo').innerHTML = `핸드 <b>#${game.handNo}</b> · 블라인드 <b>${game.sb.toLocaleString()}/${game.bb.toLocaleString()}</b>${game.ante ? ` · 앤티 <b>${game.ante.toLocaleString()}</b>${game.cfg.bbAnte ? '(BB)' : ''}` : ''}${lvl}`;
    $('modePractice').classList.toggle('on', S.uiMode === 'practice');
    $('modeGuide').classList.toggle('on', S.uiMode === 'guide');
  }

  function winnersSet() {
    const set = new Set();
    if (game.handOver && game.result) for (const pot of game.result.pots) for (const id of pot.winners) set.add(id);
    return set;
  }

  function renderTable() {
    const n = game.players.length;
    const me = human();
    const h = me ? me.id : 0;
    const winners = winnersSet();
    const showdown = game.handOver && game.result && game.result.type === 'showdown';
    const hl = new Set();
    if (showdown) for (const id of winners) for (const c of game.players[id].best5 || []) hl.add(c);
    let html = '';
    for (const p of game.players) {
      const rel = (p.id - h + n) % n;
      const ang = Math.PI / 2 + (rel * 2 * Math.PI) / n;
      const cos = Math.cos(ang), sin = Math.sin(ang);
      const x = 50 + 43 * cos, y = 50 + 39 * sin;
      const cls = ['seat'];
      if (isMe(p)) cls.push('me');
      if (p.out) cls.push('out');
      else if (p.inHand && p.folded) cls.push('folded');
      if (!game.handOver && game.toAct === p.id && !game.runoutPending) cls.push('active');
      if (winners.has(p.id)) cls.push('winner');
      let cards = '';
      const nCards = p.cards.length || p.nCards || 0;   // 원격: 남의 카드는 장 수만 옴
      if (p.inHand && nCards) {
        const faceUp = p.cards.length && (isMe(p) || p.shown || (showBots() && !p.folded) || (showBots() && game.handOver));
        if (p.folded && !isMe(p) && !showBots()) cards = '';
        else if (faceUp) cards = p.cards.map((c) => cardHTML(c, showdown ? (hl.has(c) ? 'hl' : (p.shown ? 'dim' : '')) : '')).join('');
        else cards = cardHTML('back').repeat(nCards);
      }
      let tag = '';
      if (p.lastAction && p.inHand) {
        const la = p.lastAction;
        const t = { fold: '폴드', check: '체크', call: '콜', bet: '벳', raise: '레이즈', allin: '올인' }[la.type] || '';
        tag = `<div class="tag ${esc(la.type)}">${t}${la.type === 'bet' || la.type === 'raise' ? ' ' + fmt(la.to) : ''}</div>`;
      }
      const thinking = !game.handOver && game.toAct === p.id && !isMe(p) && !game.runoutPending ? '<div class="thinking">생각 중…</div>' : '';
      const hn = p.shown && p.handName ? `<div class="hand-name">${esc(p.handName)}</div>` : '';
      const timer = src.timer && src.timer.seat === p.id ? `<div class="timer-bar" style="width:${(src.timer.left / src.timer.total) * 100}%"></div>` : '';
      const si = multi && src.seatInfo ? src.seatInfo(p.id) : null;
      const badge = si && si.away ? '<span class="away-tag">자리 비움</span>' : p.isHuman && !isMe(p) && multi ? '<span class="human-tag">사람</span>' : '';
      html += `<div class="${cls.join(' ')}" style="left:${x}%;top:${y}%">
        <div class="hole">${cards}</div>
        <div class="plate">${tag}
          <div class="name">${esc(p.name)}${p.posLabel && p.inHand ? `<span class="pos">${esc(p.posLabel)}</span>` : ''}${!p.isHuman ? `<span class="prof prof-${esc(p.profile)}" title="${esc((St.PROFILES[p.profile] || St.PROFILES.gto).desc)}">${(St.PROFILES[p.profile] || St.PROFILES.gto).short}</span>` : ''}${badge}</div>
          <div class="stack">${p.out ? (p.place ? p.place + '위' : 'OUT') : fmt(p.stack)}${game.handOver && p.inHand && p.net ? ` <span class="${p.net > 0 ? 'pos-net' : 'neg-net'}">${p.net > 0 ? '+' : ''}${fmt(p.net)}</span>` : ''}</div>
          ${hn}${thinking}${timer}
        </div></div>`;
      if (p.bet > 0) html += `<div class="bet-chip" style="left:${50 + 30 * cos}%;top:${50 + 28 * sin}%">${fmt(p.bet)}</div>`;
      if (p.id === game.button && game.handNo > 0) {
        const a2 = ang + 0.22;
        html += `<div class="dealer-btn" style="left:${50 + 33 * Math.cos(a2)}%;top:${50 + 29 * Math.sin(a2)}%">D</div>`;
      }
    }
    $('seats').innerHTML = html;

    // 보드
    let b = '';
    for (let i = 0; i < 5; i++) {
      const c = game.board[i];
      b += c == null ? cardHTML(null) : cardHTML(c, showdown ? (hl.has(c) ? 'hl' : 'dim') : '');
    }
    $('board').innerHTML = b;
    $('streetLabel').textContent = game.handNo ? (game.handOver ? '핸드 종료' : STREET_KO[game.street] || '') : '';

    // 팟
    const pot = game.pot();
    const collected = pot - game.currentBets();
    let potHtml = `팟 ${fmt(collected)}`;
    if (game.currentBets() > 0 && !game.handOver) potHtml += `<span class="side-pots">베팅 포함 ${fmt(pot)}</span>`;
    if (!game.handOver && game.livePlayers().some((p) => p.allIn)) {
      const pots = H.Game.computePots(game.players);
      if (pots.length > 1) potHtml += `<span class="side-pots">${pots.map((pp, i) => (i ? `사이드${i} ` : '메인 ') + fmt(pp.amount)).join(' · ')}</span>`;
    }
    if (game.handOver && game.result) potHtml = `팟 ${fmt(game.result.pots.reduce((s, p) => s + p.amount, 0))}`;
    $('pot').innerHTML = potHtml;

    // 배너
    const banner = $('banner');
    if (game.handOver && game.result) {
      const lines = game.result.pots.map((pt) => {
        const names = pt.winners.map((id) => game.players[id].name).join(' · ');
        return `${esc(names)} +${fmt(pt.amount)}${pt.handName ? ` — ${esc(pt.handName)}` : ''}${game.result.pots.length > 1 ? (pt.index ? ` (사이드${pt.index})` : ' (메인)') : ''}`;
      });
      let sub = '';
      const me2 = human();
      if (me2 && me2.inHand) sub = `<div class="sub">내 결과: ${me2.net >= 0 ? '+' : ''}${fmt(me2.net)}</div>`;
      if (game.gameOver) {
        const w = game.players.find((p) => !p.out);
        lines.push(`🏁 게임 종료 — 우승 ${esc(w ? w.name : '')}${me2 && me2.place ? ` · 내 순위 ${me2.place}위` : ''}`);
      }
      banner.innerHTML = lines.join('<br>') + sub;
      banner.classList.remove('hidden');
    } else banner.classList.add('hidden');
  }

  function presetList(L) {
    const pot = game.pot();
    const bb = game.bb;
    const out = [];
    if (game.street === 'preflop') {
      const limpers = game.actions.filter((a) => a.street === 'preflop' && a.type === 'call' && a.raisesBefore === 0).length;
      if (game.currentBet <= bb) for (const x of [2, 2.5, 3, 4]) out.push([x + 'BB', Math.round((x + limpers) * bb)]);
      else for (const x of [2.5, 3, 4, 5]) out.push([x + 'x', Math.round(game.currentBet * x)]);
    } else {
      for (const [lab, f] of [['33%', 0.33], ['50%', 0.5], ['66%', 0.66], ['75%', 0.75], ['팟', 1], ['1.5팟', 1.5]]) {
        out.push([lab, Math.round(game.currentBet === 0 ? pot * f : game.currentBet + f * (pot + L.toCall))]);
      }
    }
    return out.map(([lab, v]) => [lab, Math.max(L.minTo, Math.min(L.maxTo, v))]);
  }

  function renderActionBar() {
    const me = human();
    const mine = isMyTurn() && !src.paused;
    const over = game.handOver || !game.handNo;
    const canNext = !multi || (src.isHost() && src.state && src.state.room.status === 'playing');
    $('controls').classList.toggle('hidden', over);
    $('nextRow').classList.toggle('hidden', !over);
    if (over) {
      const needRebuy = me && me.needsRebuy;
      $('btnNext').classList.toggle('hidden', !!needRebuy || game.gameOver || !canNext);
      $('btnRebuy').classList.toggle('hidden', !needRebuy);
      $('btnSpectate').classList.toggle('hidden', !needRebuy);
      $('btnRebuy').textContent = me ? `리바이 (+${fmt(me.buyIn)})` : '리바이';
    }
    renderStatus();
    if (over) return;
    for (const id of ['btnFold', 'btnCall', 'btnRaise', 'btnAllin']) $(id).disabled = !mine;
    $('btnHint').disabled = !mine || S.uiMode === 'guide';
    $('btnHint').classList.toggle('hidden', S.uiMode === 'guide');
    ['btnFold', 'btnCall', 'btnRaise', 'btnAllin'].forEach((id) => $(id).classList.remove('suggest'));
    if (!mine) { $('presets').innerHTML = ''; $('raiseSlider').disabled = true; $('raiseInput').disabled = true; return; }
    const L = game.legal(me);
    $('btnFold').disabled = L.toCall === 0;
    $('btnCall').innerHTML = (L.toCall > 0 ? `콜 ${fmt(L.toCall)}` : '체크') + ' <kbd>C</kbd>';
    raiseVal = Math.max(L.minTo, Math.min(L.maxTo, raiseVal));
    $('btnRaise').disabled = !L.canRaise;
    $('btnAllin').disabled = !L.canRaise && L.toCall === 0;
    $('btnAllin').innerHTML = `올인 ${fmt(L.maxTo)} <kbd>A</kbd>`;
    $('btnRaise').innerHTML = (raiseVal >= L.maxTo ? '올인' : `${L.isBet ? '벳' : '레이즈'} ${fmt(raiseVal)}`) + ' <kbd>R</kbd>';
    const sl = $('raiseSlider'), inp = $('raiseInput');
    sl.disabled = inp.disabled = !L.canRaise;
    sl.min = inp.min = L.minTo; sl.max = inp.max = L.maxTo; sl.step = 1;
    sl.value = raiseVal;
    if (document.activeElement !== inp) inp.value = raiseVal;
    $('presets').innerHTML = L.canRaise ? presetList(L).map(([lab, v]) => `<button data-v="${v}">${lab}</button>`).join('') : '';
    // 가이드 모드: 추천 액션 버튼 강조
    if (S.uiMode === 'guide' && humanAdvice) {
      const a = humanAdvice;
      const best = [['btnRaise', a.pRaise], ['btnCall', L.toCall > 0 ? a.pCall : a.pCall + a.pFold], ['btnFold', L.toCall > 0 ? a.pFold : 0]].sort((x, y) => y[1] - x[1])[0];
      $(best[0] === 'btnRaise' && a.raiseTo >= L.maxTo ? 'btnAllin' : best[0]).classList.add('suggest');
    }
  }

  function renderStatus() {
    const me = human();
    let s = '';
    if (!game || !game.handNo) s = '';
    else if (game.gameOver) s = multi ? '<b>게임 종료</b> — 대기실에서 방장이 새 게임을 시작할 수 있습니다' : '<b>게임 종료</b> — 설정에서 새 게임을 시작하세요';
    else if (multi && src.paused && game.handOver) s = { host: '<b>방장이 일시정지했습니다</b>', empty: '<b>일시정지</b> — 플레이할 사람이 없습니다', restored: '<b>서버가 재시작되었습니다</b> — 좌석에 앉은 사람이 돌아오면 이어서 진행합니다' }[src.state.room.pauseReason] || '<b>일시정지</b>';
    else if (game.handOver) s = me && me.needsRebuy ? '<b>칩을 모두 잃었습니다.</b> 리바이하거나 관전할 수 있습니다' : multi ? (src.state.room.config.autoNext ? '핸드 종료 — 곧 다음 핸드가 시작됩니다' : src.isHost() ? '핸드 종료 — 다음 핸드를 시작하세요' : '핸드 종료 — 방장이 다음 핸드를 시작합니다') : '핸드 종료 — 다음 핸드를 시작하세요';
    else if (src.paused) s = '<b>일시정지</b>';
    else if (game.runoutPending) s = '올인 — 보드 오픈 중…';
    else if (isMyTurn()) {
      const L = game.legal(me);
      s = `<b>내 차례</b> · ${L.toCall ? `콜 ${fmt(L.toCall)}` : '체크 가능'} · 팟 ${fmt(game.pot())} · 내 스택 ${fmt(me.stack)}${src.timer && src.timer.seat === me.id ? ` · ⏱ ${src.timer.left}초` : ''}`;
    } else {
      const p = game.players[game.toAct];
      s = p ? `${esc(p.name)}(${p.posLabel}) 생각 중…${src.timer && src.timer.seat === p.id ? ` ⏱ ${src.timer.left}초` : ''}` : '';
      if (me && me.inHand && me.folded) s += ' · 이번 핸드는 폴드했습니다';
      else if (multi && !me) s += ' · 관전 중';
    }
    $('statusText').innerHTML = s;
  }

  /* ───────── 가이드 패널 ───────── */
  const BASICS = `
    <h3>처음이라면</h3>
    <ul>
      <li><b>족보 순서</b> (강→약): 스트레이트 플러시 › 포카드 › 풀하우스 › 플러시 › 스트레이트 › 트리플 › 투페어 › 원페어 › 하이카드</li>
      <li><b>포지션</b>: 버튼(D)에 가까울수록 나중에 행동해서 유리 → 더 많은 핸드를 플레이</li>
      <li><b>에쿼티</b>: 지금 카드로 끝까지 갔을 때 이길 확률</li>
      <li><b>팟 오즈</b>: 콜 ÷ (팟 + 콜). 에쿼티가 이보다 높으면 콜이 장기적으로 이득</li>
      <li><b>레인지</b>: 상대가 그 액션으로 가지고 있을 법한 핸드 전체 묶음</li>
    </ul>`;

  function renderGuide() {
    const box = $('tab-guide');
    const me = human();
    const mine = isMyTurn();
    let html = '';
    if (mine && S.uiMode === 'practice' && !hintRevealed) {
      html += `<div class="guide-empty"><h3>내 차례</h3><p>스스로 판단해 보세요. 막히면 힌트를 열 수 있습니다.</p>
        <button class="reveal" id="btnReveal">힌트 보기 (H)</button>
        <p class="small">액션 후 로그 탭에 차트 일치 여부가 표시됩니다.</p></div>`;
    } else if (mine && guideInfo) {
      html += guideHTML(guideInfo);
    } else {
      if (S.uiMode === 'guide' && me && me.inHand && !me.folded && game && !game.handOver) {
        html += `<div class="guide-empty"><h3>상대 차례 — 읽기 연습</h3></div>`;
      } else {
        html += `<div class="guide-empty">${S.uiMode === 'guide' ? '<h3>가이드 모드</h3><p>내 차례가 되면 확률·레인지·추천 액션을 자동으로 보여줍니다.</p>' : '<h3>연습 모드</h3><p>내 차례에 <b>H</b>를 누르면 힌트를 볼 수 있습니다. 상단에서 가이드 모드로 바꾸면 항상 해설이 나옵니다.</p>'}</div>`;
      }
      if (recentReads.length) {
        html += `<div class="g-sec"><h4>상대 액션 해설</h4>${recentReads.map((r) => `<div class="g-item"><div class="row"><span class="lbl">${esc(r.who)}</span><span class="val">${esc(r.act)}</span></div><div class="tip">${esc(r.read)}</div></div>`).join('')}</div>`;
      }
      if (me && me.inHand && me.cards.length && game.handNo) {
        const hr = H.Guide.computeHandRank()[Rg.handClass(me.cards[0], me.cards[1])];
        let made = '';
        if (game.board.length >= 3) made = ` · 현재 ${Ev.describe(Ev.evaluate(me.cards.concat(game.board)))}`;
        html += `<div class="g-sec"><h4>내 핸드</h4><div class="g-item"><div class="row"><span class="lbl">${cardsText(me.cards)} (${me.posLabel})</span><span class="val">상위 ${hr.topPct.toFixed(0)}%${made}</span></div><div class="tip">${esc(H.Guide.posTip(me.posLabel))}</div></div></div>`;
      }
      html += `<div class="guide-empty">${BASICS}</div>`;
    }
    box.innerHTML = html;
    const rv = $('btnReveal');
    if (rv) rv.onclick = revealHint;
    box.querySelectorAll('[data-chart]').forEach((a) => (a.onclick = () => openRange(a.dataset.chart, a.dataset.hand)));
  }

  function guideHTML(g) {
    const recBar = g.rec.map((r) => `<div class="${r.key}" style="width:${r.p * 100}%" title="${esc(r.label)} ${Math.round(r.p * 100)}%">${r.p > 0.12 ? esc(r.label) + ' ' + Math.round(r.p * 100) + '%' : ''}</div>`).join('');
    let html = `<div class="guide-head">${esc(g.headline)}</div><div class="guide-rec">${recBar}</div>`;
    html += `<ul class="guide-why">${g.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`;
    if (g.chartKey) html += `<div class="g-item"><a data-chart="${g.chartKey}" data-hand="${g.hand}">📊 이 상황의 차트 보기</a></div>`;
    for (const sec of g.sections) {
      html += `<div class="g-sec"><h4>${esc(sec.title)}</h4>`;
      for (const it of sec.items) {
        html += `<div class="g-item"><div class="row"><span class="lbl">${esc(it.label)}</span><span class="val ${it.tone || ''}">${esc(it.value)}</span></div>`;
        if (it.bar != null) html += `<div class="g-bar"><i style="width:${Math.min(100, it.bar * 100)}%"></i></div>`;
        if (it.tip) html += `<div class="tip">${esc(it.tip)}</div>`;
        if (it.chartKey) html += `<a data-chart="${it.chartKey}" data-hand="">레인지 보기</a>`;
        html += `</div>`;
      }
      html += `</div>`;
    }
    return html;
  }

  function revealHint() {
    if (!isMyTurn()) return;
    hintRevealed = true;
    guideInfo = H.Guide.analyze(game, human(), { iters: +S.eqIters || 600, advice: humanAdvice });
    showTab('guide');
    renderGuide();
  }

  /* ───────── 기록 / 통계 ───────── */
  function renderHistory() {
    const me = human();
    const hs = game.history.slice(-60).reverse();
    $('tab-history').innerHTML = hs.length ? hs.map((h) => {
      const mine = h.players.find((p) => me && p.id === me.id);
      const net = mine ? mine.net : 0;
      const lines = (handLogs[h.handNo] || []).map((l) => `<div class="log-line ${l.cls}">${esc(l.text)}</div>`).join('');
      return `<details class="hist"><summary>#${h.handNo} ${mine ? mine.cards.map(miniCard).join('') + ' ' + mine.pos : '(관전)'} <span class="muted">${h.board.map(miniCard).join('')}</span>
        <span class="net ${net > 0 ? 'pos-net' : net < 0 ? 'neg-net' : ''}">${net > 0 ? '+' : ''}${fmt(net)}</span></summary>${lines}</details>`;
    }).join('') : '<p class="muted">아직 기록이 없습니다.</p>';
  }

  function renderStats() {
    const s = stats;
    const pc = (a, b) => (b ? ((a / b) * 100).toFixed(0) + '%' : '-');
    const me = human();
    const bb100 = s.hands ? ((s.netBB / s.hands) * 100).toFixed(1) : '-';
    const card = (k, v, d) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div>${d ? `<div class="d">${d}</div>` : ''}</div>`;
    let html = '<div class="stat-grid">';
    html += card('플레이 핸드', s.hands);
    html += card('손익', `${s.net >= 0 ? '+' : ''}${Math.round(s.net).toLocaleString()}`, `${s.netBB >= 0 ? '+' : ''}${s.netBB.toFixed(1)}BB · ${bb100} BB/100`);
    html += card('VPIP', pc(s.vpip, s.hands), '자발적으로 팟에 참여한 비율 (6인 정석 ≈ 22~26%)');
    html += card('PFR', pc(s.pfr, s.hands), '프리플랍 레이즈 비율 (≈ 18~22%)');
    html += card('3벳', pc(s.tb, s.tbOpp), '오픈을 마주했을 때 3벳 비율 (≈ 7~10%)');
    html += card('WTSD / W$SD', `${pc(s.wtsd, s.sawFlop)} / ${pc(s.wsd, s.wtsd)}`, '쇼다운 간 비율 / 쇼다운 승률');
    html += card('프리플랍 차트 일치', pc(s.preMatch, s.pre), `${s.preMatch}/${s.pre} 결정`);
    html += card('포스트플랍 가이드 일치', pc(s.postMatch, s.post), `${s.postMatch}/${s.post} 결정`);
    if (me) html += card('현재 스택', fmt(me.stack), `리바이 ${me.rebuys}회`);
    html += '</div>';
    // 상대 HUD
    const bots = game.players.filter((p) => !isMe(p));
    html += `<h4 style="margin:14px 0 2px">상대 통계 (HUD)</h4><div class="muted small">VPIP=참여율 · PFR=프리플랍 레이즈율 · AF=포스트플랍 벳·레이즈/콜 비율</div>
      <table class="opp-table"><tr><th>이름</th><th>핸드</th><th>VPIP</th><th>PFR</th><th>AF</th></tr>${bots.map((p) => {
        const o = oppStats[p.id] || { hands: 0, vpip: 0, pfr: 0, aggr: 0, pass: 0 };
        const pr = St.PROFILES[p.profile] || St.PROFILES.gto;
        return `<tr><td>${esc(p.name)} ${p.isHuman ? '<span class="human-tag">사람</span>' : `<span class="prof prof-${pr.id}">${pr.short}</span>`}</td><td>${o.hands}</td><td>${pc(o.vpip, o.hands)}</td><td>${pc(o.pfr, o.hands)}</td><td>${o.pass ? (o.aggr / o.pass).toFixed(1) : o.aggr ? '∞' : '-'}</td></tr>`;
      }).join('')}</table>
      <div class="muted small">참고 기준(시뮬레이션 6인): GTO 20/15 · 보수 12/8 · 공격 31/25 · 콜링 36/11 · 랜덤 31/22</div>`;
    if (s.mistakes.length) {
      html += `<h4 style="margin:14px 0 6px">최근 다르게 플레이한 지점</h4>`;
      html += s.mistakes.map((m) => `<div class="g-sec small"><b>#${m.handNo} ${m.street}</b> ${esc(m.hand)} @ ${esc(m.pos)}<br><span class="muted">${esc(m.situation)}</span><br>내 선택: <span class="log-bad">${esc(m.did)}</span> · 권장: <span class="log-good">${esc(m.rec)}</span></div>`).join('');
    }
    $('tab-stats').innerHTML = html;
  }

  function showTab(name) {
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-body').forEach((el) => el.classList.toggle('hidden', el.id !== 'tab-' + name));
    if (name === 'log') $('tab-log').scrollTop = $('tab-log').scrollHeight;
  }

  /* ───────── 레인지 차트 ───────── */
  function buildRangeSelect() {
    const sel = $('rangeSelect');
    const groups = {};
    for (const [key, def] of Object.entries(Rg.CHART_DEFS)) (groups[def.group] = groups[def.group] || []).push([key, def]);
    sel.innerHTML = Object.entries(groups).map(([g, items]) =>
      `<optgroup label="${g}">${items.map(([k, d]) => `<option value="${k}">${esc(d.title)}</option>`).join('')}</optgroup>`).join('');
    sel.onchange = () => drawRange(sel.value, $('rangeDlg').dataset.hand || '');
  }
  function openRange(key, hand) {
    const me = human();
    if (!hand && me && me.cards && me.cards.length === 2) hand = Rg.handClass(me.cards[0], me.cards[1]);
    $('rangeDlg').dataset.hand = hand || '';
    $('rangeSelect').value = key || 'RFI:3';
    drawRange($('rangeSelect').value, hand);
    if (!$('rangeDlg').open) $('rangeDlg').showModal();
  }
  function drawRange(key, hand) {
    const ch = Rg.getChart(key);
    let html = '';
    for (const row of Rg.GRID) for (const lab of row) {
      const r = ch.raise.get(lab) || 0;
      const c = (1 - r) * (ch.call.get(lab) || 0);
      const a = r * 100, b = (r + c) * 100;
      html += `<div class="rc ${lab === hand ? 'mine' : ''}" title="${lab}: 레이즈 ${Math.round(r * 100)}% · 콜 ${Math.round(c * 100)}%"
        style="background:linear-gradient(to right, var(--raise) 0 ${a}%, var(--call) ${a}% ${b}%, #2b333c ${b}% 100%)">${lab}</div>`;
    }
    $('rangeGrid').innerHTML = html;
    const rp = Rg.rangePct(ch.raise);
    const callMap = new Map();
    for (const [lab, c] of ch.call) callMap.set(lab, c * (1 - (ch.raise.get(lab) || 0)));
    const cp = Rg.rangePct(callMap);
    let info = `<h3 style="margin-top:0">${esc(ch.title)}</h3><p>레이즈 <b>${rp.toFixed(1)}%</b>${cp > 0 ? ` · 콜 <b>${cp.toFixed(1)}%</b>` : ''} · 폴드 ${(100 - rp - cp).toFixed(1)}%</p>`;
    if (hand) {
      const r = ch.raise.get(hand) || 0, c = (1 - r) * (ch.call.get(hand) || 0);
      info += `<p>내 핸드 <b>${hand}</b>: ${r ? `레이즈 ${Math.round(r * 100)}% ` : ''}${c ? `콜 ${Math.round(c * 100)}% ` : ''}${!r && !c ? '폴드' : ''}</p>`;
    }
    $('rangeInfo').innerHTML = info;
  }

  /* ───────── 설정 다이얼로그 ───────── */
  let draft = null;
  function openSettings() {
    draft = JSON.parse(JSON.stringify(S));
    const f = $('settingsForm');
    f.numPlayers.innerHTML = Array.from({ length: 9 }, (_, i) => `<option value="${i + 2}">${i + 2}인${i + 2 === 2 ? ' (헤즈업)' : i + 2 === 6 ? ' (6-max)' : i + 2 === 9 ? ' (풀링)' : ''}</option>`).join('');
    for (const k of ['numPlayers', 'mode', 'levelHands', 'sb', 'bb', 'ante', 'uiMode', 'botDelay', 'actionTimer', 'nextDelay', 'eqIters']) f[k].value = draft[k];
    for (const k of ['bbAnte', 'autoRebuy', 'autoNext', 'showBotCards', 'unitBB', 'fourColor']) f[k].checked = !!draft[k];
    $('bulkStack').value = draft.players[0].stack;
    $('bulkProfile').innerHTML = Object.values(St.PROFILES).map((pr) => `<option value="${pr.id}">${pr.name}</option>`).join('');
    $('profileHelp').innerHTML = Object.values(St.PROFILES).map((pr) => `<b>${pr.short}</b> ${esc(pr.desc)}`).join(' · ');
    drawSeatRows();
    $('settingsDlg').showModal();
  }
  function drawSeatRows() {
    const f = $('settingsForm');
    const n = +f.numPlayers.value;
    if (draft.humanSeat >= n) draft.humanSeat = 0;
    f.buttonSeat.innerHTML = `<option value="-1">랜덤</option>` + Array.from({ length: n }, (_, i) => `<option value="${i}">${i + 1}번 (${esc(draft.players[i].name)})</option>`).join('');
    f.buttonSeat.value = draft.buttonSeat < n ? draft.buttonSeat : -1;
    let html = '';
    for (let i = 0; i < n; i++) {
      const p = draft.players[i];
      html += `<tr data-i="${i}">
        <td>${i + 1}</td>
        <td><input type="radio" name="hs" value="${i}" ${draft.humanSeat === i ? 'checked' : ''}></td>
        <td><input type="text" data-k="name" value="${esc(p.name)}" maxlength="12"></td>
        <td>${draft.humanSeat === i ? '<span class="muted">— (나)</span>' : `<select data-k="profile">${Object.values(St.PROFILES).map((pr) => `<option value="${pr.id}" title="${esc(pr.desc)}">${pr.name}</option>`).join('')}</select>`}</td>
        <td><input type="number" data-k="stack" min="1" value="${p.stack}"></td>
        <td><button type="button" data-mv="-1">▲</button> <button type="button" data-mv="1">▼</button></td></tr>`;
    }
    $('seatRows').innerHTML = html;
    $('seatRows').querySelectorAll('tr').forEach((tr) => {
      const i = +tr.dataset.i;
      const ps = tr.querySelector('[data-k=profile]');
      if (ps) ps.value = St.PROFILES[draft.players[i].profile] ? draft.players[i].profile : 'gto';
      tr.querySelectorAll('[data-k]').forEach((inp) => inp.addEventListener('input', () => {
        draft.players[i][inp.dataset.k] = inp.dataset.k === 'stack' ? +inp.value : inp.value;
      }));
      tr.querySelector('[name=hs]').addEventListener('change', () => {
        // 내 자리를 옮기면 이름도 같이 옮김
        const old = draft.humanSeat;
        [draft.players[old].name, draft.players[i].name] = [draft.players[i].name, draft.players[old].name];
        draft.humanSeat = i;
        drawSeatRows();
      });
      tr.querySelectorAll('[data-mv]').forEach((b) => b.addEventListener('click', () => {
        const j = i + +b.dataset.mv;
        if (j < 0 || j >= n) return;
        [draft.players[i], draft.players[j]] = [draft.players[j], draft.players[i]];
        if (draft.humanSeat === i) draft.humanSeat = j; else if (draft.humanSeat === j) draft.humanSeat = i;
        drawSeatRows();
      }));
    });
  }
  function applySettings() {
    const f = $('settingsForm');
    const num = (k) => +f[k].value;
    const next = Object.assign({}, draft);
    for (const k of ['numPlayers', 'levelHands', 'sb', 'bb', 'ante', 'botDelay', 'actionTimer', 'nextDelay', 'eqIters', 'buttonSeat']) next[k] = num(k);
    next.mode = f.mode.value; next.uiMode = f.uiMode.value;
    for (const k of ['bbAnte', 'autoRebuy', 'autoNext', 'showBotCards', 'unitBB', 'fourColor']) next[k] = f[k].checked;
    if (!(next.sb > 0 && next.bb > next.sb)) { alert('빅 블라인드는 스몰 블라인드보다 커야 합니다.'); return false; }
    if (next.ante < 0) { alert('앤티는 0 이상이어야 합니다.'); return false; }
    for (let i = 0; i < next.numPlayers; i++) {
      if (!(next.players[i].stack >= next.bb)) { alert(`${i + 1}번 좌석 칩은 빅 블라인드 이상이어야 합니다.`); return false; }
      if (!String(next.players[i].name).trim()) next.players[i].name = BOT_NAMES[i];
    }
    next.eqIters = Math.max(100, Math.min(5000, next.eqIters || 600));
    S = next;
    saveSettings();
    return true;
  }

  /* ───────── 이벤트 바인딩 ───────── */
  function bind() {
    $('btnFold').onclick = () => humanAction('fold');
    $('btnCall').onclick = () => { if (!isMyTurn()) return; const L = game.legal(human()); humanAction(L.toCall > 0 ? 'call' : 'check'); };
    $('btnRaise').onclick = () => humanAction('raise', raiseVal);
    $('btnAllin').onclick = () => humanAction('allin');
    $('btnHint').onclick = revealHint;
    $('btnNext').onclick = startNext;
    $('btnRebuy').onclick = () => { $('banner').classList.add('hidden'); src.rebuy(); };   // 멀티: 서버에 리바이 요청
    $('btnSpectate').onclick = () => { $('banner').classList.add('hidden'); src.sitOut(); };
    $('raiseSlider').oninput = (e) => { raiseVal = +e.target.value; renderActionBar(); };
    $('raiseInput').onchange = (e) => { raiseVal = +e.target.value; renderActionBar(); };
    $('raiseInput').onkeydown = (e) => { if (e.key === 'Enter') { raiseVal = +e.target.value; humanAction('raise', raiseVal); } };
    $('presets').onclick = (e) => { const v = e.target.dataset && e.target.dataset.v; if (v) { raiseVal = +v; renderActionBar(); } };
    $('tabs').onclick = (e) => { if (e.target.dataset.tab) showTab(e.target.dataset.tab); };
    $('btnPause').onclick = () => {
      if (multi && !src.isHost()) return;
      const pausing = multi ? !(src.paused || (src.state && src.state.room.pauseRequested)) : !src.paused;
      src.setPaused(pausing);
      if (!multi) $('btnPause').textContent = src.paused ? '계속' : '일시정지';
    };
    for (const b of [$('modePractice'), $('modeGuide')]) b.onclick = () => {
      S.uiMode = b.dataset.mode; saveSettings();
      if (isMyTurn()) {
        hintRevealed = S.uiMode === 'guide';
        if (hintRevealed && !guideInfo) guideInfo = H.Guide.analyze(game, human(), { iters: +S.eqIters || 600, advice: humanAdvice });
        if (hintRevealed) showTab('guide');
      }
      render();
    };
    $('btnSettings').onclick = openSettings;
    $('settingsForm').numPlayers.onchange = drawSeatRows;
    $('bulkApply').onclick = () => {
      const v = +$('bulkStack').value;
      if (v > 0) { draft.players.forEach((p) => (p.stack = v)); drawSeatRows(); }
    };
    $('bulkProfileApply').onclick = () => {
      const v = $('bulkProfile').value;
      draft.players.forEach((p, i) => { if (i !== draft.humanSeat) p.profile = v; });
      drawSeatRows();
    };
    $('bulkProfileRandom').onclick = () => {
      const ids = Object.keys(St.PROFILES);
      draft.players.forEach((p, i) => { if (i !== draft.humanSeat) p.profile = ids[Math.floor(Math.random() * ids.length)]; });
      drawSeatRows();
    };
    $('btnResetDefaults').onclick = () => {
      draft = defaultSettings();
      const f = $('settingsForm');
      for (const k of ['numPlayers', 'mode', 'levelHands', 'sb', 'bb', 'ante', 'uiMode', 'botDelay', 'actionTimer', 'nextDelay', 'eqIters']) f[k].value = draft[k];
      for (const k of ['bbAnte', 'autoRebuy', 'autoNext', 'showBotCards', 'unitBB', 'fourColor']) f[k].checked = !!draft[k];
      drawSeatRows();
    };
    $('btnApply').onclick = () => {
      if (!applySettings()) return;
      $('settingsDlg').close();
      if (multi) { document.body.classList.toggle('four', !!S.fourColor); render(); }   // 멀티: 화면 설정만 적용
      else newGame();
    };
    $('btnRanges').onclick = () => {
      const me = human();
      openRange(me && me.posKey != null && me.posKey !== 'BB' ? Rg.rfiKey(me.posKey) : 'RFI:3');
    };
    $('rangeClose').onclick = () => $('rangeDlg').close();

    document.addEventListener('keydown', (e) => {
      if (document.querySelector('dialog[open]')) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      const k = e.key.toLowerCase();
      if ((k === ' ' || k === 'n') && game && game.handOver && !$('btnNext').classList.contains('hidden')) { e.preventDefault(); startNext(); return; }
      if (!isMyTurn()) return;
      const L = game.legal(human());
      if (k === 'f' && L.toCall > 0) humanAction('fold');
      else if (k === 'c' || k === 'x') humanAction(L.toCall > 0 ? 'call' : 'check');
      else if (k === 'r' && L.canRaise) humanAction('raise', raiseVal);
      else if (k === 'a') humanAction('allin');
      else if (k === 'h') revealHint();
    });
  }

  /* ───────── 시작 ───────── */
  H.App = { attachSource, newGame, render, renderStats, showTab, logLine, isMulti: () => multi, settings: () => S };
  buildRangeSelect();
  bind();
  document.body.classList.toggle('four', !!S.fourColor);
  // ?room=… 또는 ?multi=1 이면 멀티(js/multi.js)가 소스를 연결한다
  const qs = new URLSearchParams(location.search);
  if (!qs.has('room') && !qs.has('multi')) newGame();
  // 핸드 순위표는 첫 가이드 표시 전에 미리 계산
  setTimeout(() => H.Guide.computeHandRank(), 50);
})();
