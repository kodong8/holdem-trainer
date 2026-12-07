/* 같이 하기(멀티) 화면: 로비 · 대기실 · 방 바 · 방 탭
 * index.html?multi=1  → 로비 (방 만들기 / 초대 링크로 입장 / 내 방)
 * index.html?room=ID  → 그 방 (대기 중이면 대기실, 진행 중이면 테이블)
 * 테이블·가이드·로그·통계는 app.js 가 RemoteSource 로 그대로 그린다.
 */
(function () {
  'use strict';
  const H = window.Holdem;
  const Net = H.Net, St = H.Strategy;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const qs = new URLSearchParams(location.search);
  const ROOM_RE = /^[A-Za-z0-9_-]{22}$/;
  const wantMulti = qs.has('multi') || qs.has('room');

  $('playSolo').classList.toggle('on', !wantMulti);
  $('playMulti').classList.toggle('on', wantMulti);

  // 관리자로 로그인했을 때만 관리자 페이지 링크 표시 (서버도 관리자 파일·API를 관리자에게만 줌)
  Net.Api.me().then((r) => {
    if (!r.ok || r.data.user.role !== 'admin' || $('adminLink')) return;
    const a = document.createElement('a');
    a.id = 'adminLink'; a.href = 'admin.html'; a.className = 'btn-link admin-link'; a.textContent = '관리자';
    document.querySelector('.top-actions').prepend(a);
  });
  if (!wantMulti) return;

  let src = null, user = null;
  let formDirty = false, formKey = '', seatsKey = '', tabKey = '', lobbyKey = '';

  /* ───── 공통 ───── */
  function toast(msg, kind) {
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.classList.add('show'), 10);
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, 3500);
  }
  const inviteUrl = (id) => location.origin + location.pathname + '?room=' + id;
  async function copyInvite(id) {
    const url = inviteUrl(id);
    try { await navigator.clipboard.writeText(url); toast('초대 링크를 복사했습니다'); }
    catch (e) { window.prompt('초대 링크를 복사하세요', url); }
  }
  function setRoomUrl(id) {
    history.replaceState(null, '', id ? '?room=' + id : '?multi=1');
    $('workLink').href = id ? 'work.html?room=' + id : 'work.html';
    formKey = seatsKey = tabKey = lobbyKey = '';
    formDirty = false;
    renderAll();
  }
  const st = () => src && src.state;
  const inRoom = () => !!(src && src.roomId && st() && st().room && st().room.id === src.roomId && st().room.status !== 'closed');
  const room = () => st().room;
  const statusKo = (r) => ({ waiting: '대기 중', playing: '진행 중', paused: '일시정지', closed: '닫힘' }[r.status] || r.status);
  const profName = (id) => (St.PROFILES[id] || St.PROFILES.gto).name;

  /* ───── 시작 ───── */
  async function init() {
    const r = await Net.Api.me();
    if (r.status === 401) return Net.goLogin();
    if (!r.ok) { $('roomOverlay').classList.remove('hidden'); $('roomOverlay').innerHTML = `<div class="panel"><h2>서버에 연결할 수 없습니다</h2><p class="muted">잠시 후 새로고침해 주세요.</p></div>`; return; }
    user = r.data.user;
    if (user.mustChangePassword) { location.href = 'login.html?change=1&next=' + encodeURIComponent(location.pathname + location.search); return; }
    const id = qs.get('room');
    src = H.RemoteSource.connect(id && ROOM_RE.test(id) ? id : null);
    H.App.attachSource(src, { multi: true });
    src.on(onEvent);
    $('btnSettings').textContent = '화면 설정';
    $('btnApply').textContent = '적용';
    if (id) $('workLink').href = 'work.html?room=' + id;
    renderAll();
  }

  function onEvent(ev) {
    switch (ev.type) {
      case 'hello': case 'render': renderAll(); break;
      case 'roomCreated': setRoomUrl(ev.roomId); break;
      case 'serverError':
        if (ev.ref !== 'act') toast(Net.errorText(ev.code), 'bad');
        if (ev.ref === 'room.join') setRoomUrl(null);
        break;
      case 'kicked': toast('방장이 이 방에서 내보냈습니다', 'bad'); setRoomUrl(null); break;
      case 'roomClosed': toast(ev.reason === 'idle' ? '아무도 없어서 방이 닫혔습니다' : '방이 닫혔습니다', 'bad'); setRoomUrl(null); break;
      case 'roomLeft': setRoomUrl(null); break;
      case 'conn': renderBar(); break;
      case 'handOver': if (!$('tab-room').classList.contains('hidden')) setTimeout(loadStats, 300); break;   // 저장 후 다시 읽기
    }
  }

  function renderAll() {
    if (!src) return;
    renderBar();
    renderOverlay();
    renderRoomTab();
    const r = inRoom() ? room() : null;
    const hostCanPause = r && src.isHost() && (r.status === 'playing' || r.status === 'paused');
    $('btnPause').classList.toggle('hidden', !hostCanPause);
    if (hostCanPause) $('btnPause').textContent = r.status === 'paused' ? '재개' : r.pauseRequested ? '일시정지 취소' : '일시정지';
  }

  /* ───── 방 바 ───── */
  function renderBar() {
    const bar = $('roomBar');
    bar.classList.remove('hidden');
    const conn = src.connStatus === 'open' ? '' : `<span class="conn-bad">${src.connStatus === 'reconnecting' ? '연결 끊김 — 다시 연결 중…' : '연결 중…'}</span>`;
    if (!inRoom()) {
      bar.innerHTML = `<span><b>같이 하기</b> · ${esc(user ? user.nickname : '')}</span>${conn}<span class="spacer"></span><button id="mLogout">로그아웃</button>`;
    } else {
      const r = room(), g = src.game;
      const humans = st().seats.filter((s) => s.kind === 'human').length;
      bar.innerHTML = `<span class="room-name">${esc(r.name)}</span><span class="muted">${statusKo(r)}${r.pauseRequested ? ' (핸드 끝나면 일시정지)' : ''} · ${r.config.mode === 'cash' ? '캐시' : '토너먼트'} · 사람 ${humans}명${g.handNo ? ' · 핸드 #' + g.handNo : ''}${r.locked ? ' · 🔒' : ''}</span>${conn}
        <span class="spacer"></span><button id="mCopy">초대 링크 복사</button><button id="mLeave">방 나가기</button>`;
    }
    bind(bar);
  }

  /* ───── 오버레이: 로비 / 대기실 ───── */
  function renderOverlay() {
    const ov = $('roomOverlay');
    if (!src.user && !inRoom()) { ov.classList.remove('hidden'); ov.innerHTML = `<div class="panel"><p class="muted">연결 중…</p></div>`; lobbyKey = ''; return; }
    if (!inRoom()) {
      if (src.roomId) { ov.classList.remove('hidden'); ov.innerHTML = `<div class="panel"><p class="muted">방에 들어가는 중…</p></div>`; lobbyKey = ''; return; }
      const key = 'lobby:' + JSON.stringify(src.myRooms);
      ov.classList.remove('hidden');
      if (key !== lobbyKey) { lobbyKey = key; ov.innerHTML = lobbyHTML(); bind(ov); }
      return;
    }
    lobbyKey = '';
    if (room().status !== 'waiting') { ov.classList.add('hidden'); formKey = seatsKey = ''; return; }
    ov.classList.remove('hidden');
    if (!ov.querySelector('.waiting')) { ov.innerHTML = waitingShellHTML(); formKey = seatsKey = ''; bind(ov); }
    renderWaiting();
  }

  function lobbyHTML() {
    const nums = Array.from({ length: 9 }, (_, i) => i + 2).map((n) => `<option value="${n}" ${n === 6 ? 'selected' : ''}>${n}인</option>`).join('');
    const mine = (src.myRooms || []).map((r) => `<li><b>${esc(r.name)}</b> <span class="muted small">${statusKo(r)} · ${r.mode === 'cash' ? '캐시' : '토너먼트'} · 사람 ${r.humans}/${r.numSeats}</span> <button data-join="${esc(r.id)}">입장</button></li>`).join('');
    return `<div class="panel lobby">
      <h2>같이 하기</h2>
      <p class="muted">초대 링크를 아는 사람만 방에 들어올 수 있습니다. 사람이 없는 좌석은 봇이 채웁니다.</p>
      <div class="lobby-grid">
        <section><h3>방 만들기</h3>
          <form id="mCreate" class="form-grid">
            <label>방 이름 <input name="name" maxlength="20" required value="${esc((user ? user.nickname : '') + '의 방')}"></label>
            <label>인원 (봇 포함) <select name="numSeats">${nums}</select></label>
            <label>게임 방식 <select name="mode"><option value="cash">캐시 게임</option><option value="tournament">토너먼트</option></select></label>
            <label>스몰 / 빅 블라인드 <span class="pair"><input name="sb" type="number" min="1" value="50"><input name="bb" type="number" min="2" value="100"></span></label>
            <label>시작 칩 <input name="startStack" type="number" min="2" value="10000"></label>
            <button class="primary">방 만들기</button>
          </form>
          <p class="small muted">봇 성향, 제한 시간, 좌석별 칩 같은 세부 설정은 대기실에서 바꿀 수 있습니다.</p>
        </section>
        <section><h3>초대 링크로 입장</h3>
          <form id="mJoin" class="form-row"><input name="link" placeholder="초대 링크 또는 방 코드" autocomplete="off"><button>입장</button></form>
          <h3>내 방</h3>
          ${mine ? `<ul class="room-list">${mine}</ul>` : '<p class="muted small">들어가 있는 방이 없습니다.</p>'}
        </section>
      </div></div>`;
  }

  function waitingShellHTML() {
    return `<div class="panel waiting">
      <div class="wr-head"><h2 id="wrTitle"></h2><span class="muted" id="wrHost"></span><span class="spacer"></span>
        <button id="mCopy">초대 링크 복사</button><button id="mLeave">방 나가기</button></div>
      <div id="wrResult"></div>
      <div class="wr-grid">
        <section><h3>좌석</h3><div id="wrSeats"></div><h3>관전 중</h3><div id="wrMembers"></div></section>
        <section><h3>게임 설정</h3><div id="wrConfig"></div></section>
      </div>
      <div class="wr-actions" id="wrActions"></div></div>`;
  }

  function renderWaiting() {
    const s = st(), r = s.room, host = src.isHost();
    $('wrTitle').textContent = r.name;
    $('wrHost').textContent = '방장 ' + (r.hostNickname || '');
    const g = src.game;
    $('wrResult').innerHTML = g && g.gameOver ? `<p class="result">🏁 지난 게임 우승: <b>${esc((g.players.find((p) => p.place === 1) || {}).name || '')}</b>${src.me() && src.me().place ? ` · 내 순위 ${src.me().place}위` : ''}</p>` : '';

    const sk = JSON.stringify([s.seats, s.members, s.me, host]);
    if (sk !== seatsKey) {
      seatsKey = sk;
      const mySeat = s.me.ownSeat;
      $('wrSeats').innerHTML = `<table class="wr-table">${s.seats.map((seat) => {
        const isMe = seat.userId === s.me.userId && seat.kind === 'human';
        let who, act = '';
        if (seat.kind === 'human') {
          who = `<b>${esc(seat.nickname)}</b>${isMe ? ' <span class="me-tag">나</span>' : ''}${seat.away ? ' <span class="away-tag">자리 비움</span>' : ''}`;
          if (isMe) act = `<button data-act="seat.leave">일어서기</button>`;
          else if (host) act = `<button data-kick="${seat.userId}">내보내기</button>`;
        } else if (seat.kind === 'open') {
          who = `<span class="muted">빈 자리 (시작하면 봇: ${esc(profName(seat.botProfile))})</span>`;
          if (mySeat == null) act = `<button class="primary" data-seat="${seat.seatNo}">앉기</button>`;
        } else who = `🤖 봇 · ${esc(profName(seat.botProfile))}`;
        const chips = seat.startStack ? ` <span class="muted small">${seat.startStack.toLocaleString()}칩</span>` : '';
        return `<tr><td>${seat.seatNo + 1}</td><td>${who}${chips}</td><td>${act}</td></tr>`;
      }).join('')}</table>`;
      const watchers = s.members.filter((m) => m.seatNo == null);
      $('wrMembers').innerHTML = watchers.length ? watchers.map((m) => `<span class="chip">${esc(m.nickname)}${host && m.userId !== s.me.userId ? ` <button class="x" data-kick="${m.userId}" title="내보내기">×</button>` : ''}</span>`).join(' ') : '<span class="muted small">없음</span>';
      const humans = s.seats.filter((x) => x.kind === 'human').length;
      $('wrActions').innerHTML = host
        ? `<button class="primary big" data-act="game.start" ${humans ? '' : 'disabled'}>게임 시작</button> <span class="muted small">${humans ? `사람 ${humans}명 + 봇 ${r.config.numSeats - humans}명으로 시작합니다` : '좌석에 앉은 사람이 있어야 시작할 수 있습니다'}</span>
           <span class="spacer"></span><label class="chk small"><input type="checkbox" id="wrLock" ${r.locked ? 'checked' : ''}> 신규 입장 막기</label> <button data-act="room.close">방 닫기</button>`
        : `<span class="muted">방장이 게임을 시작하기를 기다리는 중입니다.</span>`;
      bind($('wrSeats')); bind($('wrMembers')); bind($('wrActions'));
      const lock = $('wrLock');
      if (lock) lock.onchange = () => src.send({ t: 'lock', locked: lock.checked });
    }

    const fk = JSON.stringify([r.name, r.config, s.seats.map((x) => [x.kind, x.botProfile, x.startStack]), host]);
    if (fk !== formKey && !formDirty) {
      formKey = fk;
      $('wrConfig').innerHTML = host ? configFormHTML(r, s.seats) : configSummaryHTML(r.config);
      if (host) bindConfigForm();
    } else if (fk !== formKey && formDirty) {
      $('wrConfig').querySelector('.dirty-note').classList.remove('hidden');
    }
  }

  const CFG_FIELDS = [
    ['numSeats', '인원 (봇 포함)', 'select'], ['mode', '게임 방식', 'mode'], ['sb', '스몰 블라인드', 'num'], ['bb', '빅 블라인드', 'num'],
    ['ante', '앤티', 'num'], ['bbAnte', 'BB 앤티', 'bool'], ['startStack', '기본 시작 칩', 'num'], ['levelHands', '블라인드 상승 주기 (핸드, 토너먼트)', 'num'],
    ['autoRebuy', '봇 자동 리바이 (캐시)', 'bool'], ['actionTimer', '액션 제한 시간 (초, 10~120)', 'num'], ['botDelay', '봇 생각 시간 (ms)', 'num'],
    ['autoNext', '다음 핸드 자동 진행', 'bool'], ['nextDelay', '자동 진행 대기 (ms)', 'num'],
    ['replaceAfterSec', '캐시: 끊긴 사람 봇 대체까지 (초)', 'num'], ['eliminateAfterSec', '토너먼트: 끊긴 사람 탈락까지 (초)', 'num'],
  ];

  function configFormHTML(r, seats) {
    const c = r.config;
    const field = ([k, label, type]) => {
      if (type === 'bool') return `<label class="chk"><input type="checkbox" name="${k}" ${c[k] ? 'checked' : ''}> ${label}</label>`;
      if (type === 'mode') return `<label>${label} <select name="mode"><option value="cash" ${c.mode === 'cash' ? 'selected' : ''}>캐시 게임</option><option value="tournament" ${c.mode === 'tournament' ? 'selected' : ''}>토너먼트</option></select></label>`;
      if (type === 'select') return `<label>${label} <select name="numSeats">${Array.from({ length: 9 }, (_, i) => i + 2).map((n) => `<option value="${n}" ${n === c.numSeats ? 'selected' : ''}>${n}인</option>`).join('')}</select></label>`;
      return `<label>${label} <input type="number" name="${k}" value="${esc(c[k])}"></label>`;
    };
    return `<form id="wrForm" class="form-grid">
      <label>방 이름 <input name="name" maxlength="20" value="${esc(r.name)}"></label>
      ${CFG_FIELDS.map(field).join('')}
      <label>시작 딜러 버튼 <select name="buttonSeat"><option value="-1">랜덤</option>${seats.map((s) => `<option value="${s.seatNo}" ${c.buttonSeat === s.seatNo ? 'selected' : ''}>${s.seatNo + 1}번</option>`).join('')}</select></label>
      <h4>좌석 구성</h4>
      <table class="wr-table" id="wrSeatCfg">${seatCfgRows(seats, c.numSeats)}</table>
      <p class="dirty-note hidden small">다른 사람이 설정을 바꿨습니다. 저장하면 내 입력으로 덮어씁니다.</p>
      <div class="form-row"><button type="submit" class="primary">설정 저장</button><button type="button" id="wrReset">되돌리기</button></div>
    </form>`;
  }

  function seatCfgRows(seats, n) {
    const profiles = Object.values(St.PROFILES);
    let html = '<tr><th>#</th><th>좌석</th><th>봇 성향</th><th>시작 칩</th></tr>';
    for (let i = 0; i < n; i++) {
      const s = seats[i] || { seatNo: i, kind: 'open', botProfile: 'gto', startStack: null };
      const human = s.kind === 'human';
      html += `<tr data-i="${i}"><td>${i + 1}</td>
        <td>${human ? `<span class="muted">${esc(s.nickname)} 착석</span>` : `<select data-k="kind"><option value="open" ${s.kind === 'open' ? 'selected' : ''}>사람 자리 (비면 봇)</option><option value="bot" ${s.kind === 'bot' ? 'selected' : ''}>봇 전용</option></select>`}</td>
        <td><select data-k="botProfile">${profiles.map((p) => `<option value="${p.id}" ${(s.botProfile || 'gto') === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></td>
        <td><input type="number" data-k="stack" placeholder="기본" value="${esc(s.startStack ?? '')}"></td></tr>`;
    }
    return html;
  }

  function bindConfigForm() {
    const f = $('wrForm');
    f.addEventListener('input', () => { formDirty = true; });
    f.numSeats.addEventListener('change', () => { $('wrSeatCfg').innerHTML = seatCfgRows(st().seats, +f.numSeats.value); });
    $('wrReset').onclick = () => { formDirty = false; formKey = ''; renderWaiting(); };
    f.onsubmit = (e) => {
      e.preventDefault();
      const config = {};
      for (const [k, , type] of CFG_FIELDS) config[k] = type === 'bool' ? f[k].checked : type === 'mode' ? f[k].value : +f[k].value;
      config.buttonSeat = +f.buttonSeat.value;
      const seats = [...$('wrSeatCfg').querySelectorAll('tr[data-i]')].map((tr) => {
        const kind = tr.querySelector('[data-k=kind]');
        const stack = tr.querySelector('[data-k=stack]').value;
        const o = { botProfile: tr.querySelector('[data-k=botProfile]').value, stack: stack === '' ? null : +stack };
        if (kind) o.kind = kind.value;
        return o;
      });
      formDirty = false;
      formKey = '';
      src.send({ t: 'room.update', name: f.name.value, config, seats });
    };
  }

  function configSummaryHTML(c) {
    const yes = (b) => (b ? '예' : '아니오');
    const rows = [
      ['인원', c.numSeats + '인'], ['방식', c.mode === 'cash' ? '캐시 게임' : `토너먼트 (${c.levelHands}핸드마다 상승)`],
      ['블라인드', `${c.sb} / ${c.bb}${c.ante ? ` · 앤티 ${c.ante}${c.bbAnte ? ' (BB 앤티)' : ''}` : ''}`], ['시작 칩', c.startStack.toLocaleString()],
      ['액션 제한 시간', c.actionTimer + '초'], ['다음 핸드 자동', yes(c.autoNext)],
      [c.mode === 'cash' ? '끊긴 사람 봇 대체' : '끊긴 사람 탈락', (c.mode === 'cash' ? c.replaceAfterSec : c.eliminateAfterSec) + '초 후'],
    ];
    return `<table class="wr-table">${rows.map(([a, b]) => `<tr><td class="muted">${a}</td><td>${esc(b)}</td></tr>`).join('')}</table>`;
  }

  /* ───── 방 탭 (게임 중) ───── */
  function renderRoomTab() {
    const box = $('tab-room');
    if (!inRoom()) { tabKey = ''; box.innerHTML = '<p class="muted">방에 들어가면 좌석과 참가자가 여기 표시됩니다.</p>'; return; }
    const s = st(), r = s.room, host = src.isHost();
    const key = JSON.stringify([s.seats, s.members, s.me, r.status, r.locked, r.config.mode]);
    if (key === tabKey) return;
    tabKey = key;
    const cash = r.config.mode === 'cash';
    const inGame = r.status === 'playing' || r.status === 'paused';
    const my = s.me.ownSeat != null ? s.seats[s.me.ownSeat] : null;
    const takeover = s.seats.some((x) => x.pending === 'takeover' && x.userId == null) && my == null;
    let html = `<div class="g-sec"><h4>${esc(r.name)}</h4><div class="small muted">방장 ${esc(r.hostNickname)} · ${statusKo(r)}</div>
      <div class="form-row"><button data-copy="1">초대 링크 복사</button><button data-act="room.leave">방 나가기</button></div></div>`;
    // 내 좌석
    html += `<div class="g-sec"><h4>내 자리</h4>`;
    if (my && my.kind === 'human') {
      html += `<div class="small">${my.seatNo + 1}번 좌석${my.pending === 'replace' ? ' · 다음 핸드부터 봇이 대신합니다' : ''}</div>`;
      if (inGame && cash) html += `<div class="form-row"><button data-act="sitOut">다음 핸드부터 쉬기</button><button data-act="sitIn">다시 참여</button><button data-act="seat.leave">자리 비우기 (봇이 대신)</button></div>`;
      if (inGame && !cash) html += `<div class="small muted">토너먼트에서 나가면 탈락 처리됩니다.</div>`;
    } else if (my && my.kind === 'bot') html += `<div class="small">${my.seatNo + 1}번 좌석을 봇이 대신하고 있습니다. ${my.pending === 'return' ? '다음 핸드부터 복귀합니다.' : ''}</div>`;
    else if (takeover) html += `<div class="small">넘겨받기 대기 중 — 다음 핸드부터 플레이합니다.</div>`;
    else {
      const free = inGame && cash ? s.seats.filter((x) => x.kind === 'bot' && x.userId == null && !x.pending) : [];
      html += `<div class="small muted">관전 중입니다.${inGame && !cash ? ' 토너먼트는 시작 후 합류할 수 없습니다.' : ''}</div>`;
      if (free.length) html += `<div class="small">봇 좌석을 넘겨받아 다음 핸드부터 참여할 수 있습니다.</div><div class="form-row">${free.map((x) => `<button data-seat="${x.seatNo}">${x.seatNo + 1}번 (${esc(profName(x.botProfile))})</button>`).join('')}</div>`;
    }
    html += `</div>`;
    // 참가자
    html += `<div class="g-sec"><h4>좌석</h4><table class="wr-table">${s.seats.map((x) => {
      const who = x.kind === 'human' ? `<b>${esc(x.nickname)}</b>${x.away ? ' <span class="away-tag">자리 비움</span>' : ''}` : x.kind === 'bot' ? `🤖 ${esc(profName(x.botProfile))}${x.userId ? ` <span class="muted small">(${esc(x.nickname)} 대신)</span>` : ''}` : '<span class="muted">빈 자리</span>';
      const kick = host && x.userId && x.userId !== s.me.userId ? `<button class="x" data-kick="${x.userId}" title="내보내기">×</button>` : '';
      const place = x.eliminatedPlace ? ` <span class="muted small">${x.eliminatedPlace}위 탈락</span>` : '';
      return `<tr><td>${x.seatNo + 1}</td><td>${who}${place}</td><td>${kick}</td></tr>`;
    }).join('')}</table>`;
    const watchers = s.members.filter((m) => m.seatNo == null);
    if (watchers.length) html += `<div class="small muted">관전: ${watchers.map((m) => esc(m.nickname)).join(', ')}</div>`;
    html += `</div>`;
    if (host) html += `<div class="g-sec"><h4>방장</h4><label class="chk small"><input type="checkbox" id="tabLock" ${r.locked ? 'checked' : ''}> 신규 입장 막기</label>
      <div class="form-row"><button data-act="room.close">방 닫기</button></div></div>`;
    html += `<div class="g-sec"><h4>내 누적 통계 (모든 방)</h4><div id="myStats" class="small muted">불러오는 중…</div><button data-stats="1">새로고침</button></div>`;
    box.innerHTML = html;
    bind(box);
    const lock = $('tabLock');
    if (lock) lock.onchange = () => src.send({ t: 'lock', locked: lock.checked });
    loadStats();
  }

  async function loadStats() {
    const el = $('myStats');
    if (!el) return;
    const r = await Net.Api.myStats();
    if (!r.ok) { el.textContent = '통계를 불러오지 못했습니다'; return; }
    const d = r.data, pc = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '-');
    el.classList.remove('muted');
    el.innerHTML = `플레이 ${d.hands}핸드 · 손익 ${d.netBB >= 0 ? '+' : ''}${d.netBB.toFixed(1)}BB (${d.hands ? ((d.netBB / d.hands) * 100).toFixed(1) : '-'} BB/100)<br>
      VPIP ${pc(d.vpip, d.hands)} · PFR ${pc(d.pfr, d.hands)} · 차트 일치 ${pc(d.chartMatch, d.chartTotal)}`;
  }

  /* ───── 버튼 동작 (위임) ───── */
  function confirmLeave() {
    const r = room(), my = st().me.ownSeat != null ? st().seats[st().me.ownSeat] : null;
    if (!my || r.status === 'waiting') return true;
    if (r.config.mode === 'tournament' && my.kind === 'human') return window.confirm('토너먼트에서 나가면 탈락 처리되고 남은 칩은 몰수됩니다. 나갈까요?');
    return window.confirm('나가면 다음 핸드부터 봇이 대신 플레이하고, 이 좌석으로 돌아올 수 없습니다. 나갈까요?');
  }
  function bind(root) {
    root.querySelectorAll('button, form').forEach((el) => {
      if (el.id === 'mLogout') el.onclick = async () => { await Net.Api.logout(); location.href = 'login.html'; };
      else if (el.id === 'mCopy' || el.dataset.copy) el.onclick = () => copyInvite(src.roomId);
      else if (el.id === 'mLeave') el.onclick = () => { if (confirmLeave()) src.send({ t: 'room.leave' }); };
      else if (el.dataset.join) el.onclick = () => { src.roomId = el.dataset.join; src.send({ t: 'room.join', roomId: el.dataset.join }); setRoomUrl(el.dataset.join); };
      else if (el.dataset.seat) el.onclick = () => src.send({ t: 'seat.take', seat: +el.dataset.seat });
      else if (el.dataset.kick) el.onclick = () => { if (window.confirm('이 사람을 방에서 내보낼까요? 다시 들어올 수 없습니다.')) src.send({ t: 'kick', userId: +el.dataset.kick }); };
      else if (el.dataset.stats) el.onclick = loadStats;
      else if (el.dataset.act) el.onclick = () => {
        const t = el.dataset.act;
        if (t === 'room.leave' && !confirmLeave()) return;
        if (t === 'room.close' && !window.confirm('방을 닫을까요? 모든 사람이 나가게 됩니다.')) return;
        if (t === 'seat.leave' && room().status !== 'waiting' && !confirmLeave()) return;
        src.send({ t });
      };
      else if (el.id === 'mCreate') el.onsubmit = (e) => {
        e.preventDefault();
        const f = e.target;
        src.send({ t: 'room.create', name: f.name.value, config: { numSeats: +f.numSeats.value, mode: f.mode.value, sb: +f.sb.value, bb: +f.bb.value, startStack: +f.startStack.value } });
      };
      else if (el.id === 'mJoin') el.onsubmit = (e) => {
        e.preventDefault();
        const v = e.target.link.value.trim();
        let id = v;
        try { const u = new URL(v); id = u.searchParams.get('room') || ''; } catch (err) { /* 코드만 입력 */ }
        if (!ROOM_RE.test(id)) { toast('초대 링크나 방 코드를 확인해 주세요', 'bad'); return; }
        src.roomId = id;
        src.send({ t: 'room.join', roomId: id });
        setRoomUrl(id);
      };
    });
  }

  init();
})();
