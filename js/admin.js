/* 관리자 화면: 대시보드 · 가입 승인 · 회원 관리 · 방 관리 · 보안 로그 · 내 계정
 * 모든 데이터는 /api/admin/* 에서 받는다 (서버가 요청마다 관리자 역할을 다시 확인)
 */
(function () {
  'use strict';
  const { Api, errorText, goLogin } = window.Holdem.Net;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const main = $('adminMain');
  let view = 'dash';
  let me = null;

  const ADMIN_ERR = {
    forbidden: '관리자 권한이 없습니다.', not_found: '대상을 찾을 수 없습니다.', bad_state: '지금 상태에서는 할 수 없습니다.',
    target_is_admin: '관리자 계정은 바꿀 수 없습니다.', self: '내 계정에는 할 수 없습니다.', room_not_found: '이미 닫힌 방입니다.',
  };
  const err = (r) => (r.status === 0 ? '서버에 연결할 수 없습니다.' : ADMIN_ERR[r.data.error] || errorText(r.data.error || 'server_error'));
  const STATUS_KO = { pending: '승인 대기', active: '정상', rejected: '거절', banned: '차단' };
  const EVENT_KO = {
    login_ok: '로그인', login_fail: '로그인 실패', login_locked: '로그인 잠금', logout: '로그아웃', signup: '가입 신청',
    approve: '승인', reject: '거절', ban: '차단', unban: '차단 해제', force_logout: '강제 로그아웃', temp_password: '임시 비밀번호 발급',
    password_change: '비밀번호 변경', admin_create: '관리자 생성', admin_password_reset: '관리자 비밀번호 재설정',
    rate_limited: '요청 제한 발동', admin_denied: '관리자 API 거부', room_create: '방 생성', room_close: '방 강제 종료',
  };
  const fmtTime = (t) => {
    if (!t) return '-';
    const d = new Date(t), p = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const ago = (t) => {
    if (!t) return '-';
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? '방금' : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`;
  };
  function toast(msg, kind) {
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.classList.add('show'), 10);
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, 3000);
  }
  const get = (path) => Api.req('GET', '/api/admin/' + path);
  const post = (path) => Api.req('POST', '/api/admin/' + path, {});

  /* ───── 화면 ───── */
  async function show(v) {
    view = v;
    document.querySelectorAll('#adminNav button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
    main.innerHTML = '<p class="muted">불러오는 중…</p>';
    await ({ dash, pending: () => users('pending'), users: () => users(null), rooms, audit, account }[v])();
  }

  async function dash() {
    const r = await get('summary');
    if (!r.ok) { main.innerHTML = `<p class="empty">${esc(err(r))}</p>`; return; }
    const d = r.data, e = d.last24h;
    updateBadge(d.users.pending);
    const card = (v, l, cls = '') => `<div class="scard ${cls}"><div class="v">${v}</div><div class="l">${l}</div></div>`;
    main.innerHTML = `<h2>대시보드</h2>
      <div class="cards">
        ${card(d.users.pending, '승인 대기', d.users.pending ? 'warn' : '')}
        ${card(d.users.active, '이용 중인 회원')}
        ${card(d.online, '지금 접속 중')}
        ${card(d.rooms.open, `열린 방 (진행 ${d.rooms.playing})`)}
        ${card(d.users.banned, '차단된 회원')}
      </div>
      <h2>최근 24시간 보안</h2>
      <div class="cards">
        ${card(e.loginOk, '로그인 성공')}
        ${card(e.loginFail, '로그인 실패', e.loginFail >= 20 ? 'bad' : e.loginFail >= 5 ? 'warn' : '')}
        ${card(e.locked, '계정 잠금', e.locked ? 'warn' : '')}
        ${card(e.rateLimited, '요청 제한 발동', e.rateLimited ? 'warn' : '')}
        ${card(e.adminDenied, '관리자 API 거부', e.adminDenied ? 'bad' : '')}
        ${card(e.signup, '가입 신청')}
      </div>
      ${d.users.pending ? '<p><button class="primary" data-go="pending">승인 대기 목록 보기</button></p>' : ''}`;
  }

  function updateBadge(n) {
    const b = $('pendingBadge');
    b.textContent = n;
    b.classList.toggle('hidden', !n);
  }

  let userFilter = { status: 'all', q: '' };
  async function users(fixed) {
    const status = fixed || userFilter.status;
    const r = await get(`users?status=${encodeURIComponent(status)}&q=${encodeURIComponent(fixed ? '' : userFilter.q)}`);
    if (!r.ok) { main.innerHTML = `<p class="empty">${esc(err(r))}</p>`; return; }
    const list = r.data.users;
    if (fixed === 'pending') updateBadge(list.length);
    const head = fixed === 'pending'
      ? `<h2>가입 승인</h2><p class="muted small">아는 사람인지 아이디·닉네임으로 확인한 뒤 승인하세요. 거절하면 그 아이디로는 로그인할 수 없습니다.</p>`
      : `<h2>회원 관리</h2>
        <form class="admin-filters" id="userFilter">
          <select name="status">${['all', 'active', 'pending', 'banned', 'rejected'].map((s) => `<option value="${s}" ${s === userFilter.status ? 'selected' : ''}>${s === 'all' ? '전체' : STATUS_KO[s]}</option>`).join('')}</select>
          <input name="q" placeholder="아이디·닉네임 검색" maxlength="20" value="${esc(userFilter.q)}"><button>검색</button>
        </form>`;
    if (!list.length) { main.innerHTML = head + `<p class="empty">${fixed === 'pending' ? '승인 대기 중인 신청이 없습니다.' : '해당하는 회원이 없습니다.'}</p>`; bindFilter(); return; }
    const rows = list.map((u) => {
      const isAdmin = u.role === 'admin';
      const acts = [];
      if (!isAdmin) {
        if (u.status === 'pending') acts.push(`<button class="primary" data-u="${u.id}" data-a="approve">승인</button>`, `<button data-u="${u.id}" data-a="reject">거절</button>`);
        if (u.status === 'rejected') acts.push(`<button data-u="${u.id}" data-a="approve">승인</button>`);
        if (u.status === 'active') acts.push(`<button data-u="${u.id}" data-a="logout">강제 로그아웃</button>`, `<button data-u="${u.id}" data-a="temp-password">임시 비밀번호</button>`, `<button class="danger" data-u="${u.id}" data-a="ban">차단</button>`);
        if (u.status === 'banned') acts.push(`<button data-u="${u.id}" data-a="unban">차단 해제</button>`);
      }
      const flags = [isAdmin ? '<span class="st st-active">관리자</span>' : '', u.mustChangePassword ? '<span class="muted small">임시 비번</span>' : '', u.lockedUntil ? '<span class="st st-pending">잠김</span>' : ''].join(' ');
      return `<tr><td>${u.online ? '<span class="dot-on" title="접속 중">●</span> ' : ''}<b>${esc(u.nickname)}</b><br><span class="muted small">${esc(u.loginId)}</span></td>
        <td><span class="st st-${u.status}">${STATUS_KO[u.status]}</span> ${flags}</td>
        <td class="small">${fmtTime(u.createdAt)}<br><span class="muted">${esc(u.signupIp || '')}</span></td>
        <td class="small">${u.approvedAt ? fmtTime(u.approvedAt) + (u.approvedBy ? ' · ' + esc(u.approvedBy) : '') : '-'}</td>
        <td class="small">${ago(u.lastSeenAt)}</td>
        <td class="acts">${acts.join('')}</td></tr>`;
    }).join('');
    main.innerHTML = head + `<table class="admin-table"><thead><tr><th>회원</th><th>상태</th><th>신청 (IP 대역)</th><th>승인</th><th>마지막 접속</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
    bindFilter();
  }
  function bindFilter() {
    const f = $('userFilter');
    if (!f) return;
    f.onsubmit = (e) => { e.preventDefault(); userFilter = { status: f.status.value, q: f.q.value.trim() }; users(null); };
  }

  const CONFIRM = {
    reject: '가입 신청을 거절할까요?', ban: '이 회원을 차단할까요? 바로 로그아웃되고, 앉아 있던 방에서 나가게 됩니다.',
    logout: '이 회원의 모든 기기에서 로그아웃할까요?', 'temp-password': '임시 비밀번호를 발급할까요? 기존 비밀번호는 더 이상 쓸 수 없고 모든 기기에서 로그아웃됩니다.',
  };
  const DONE = { approve: '승인했습니다', reject: '거절했습니다', ban: '차단했습니다', unban: '차단을 해제했습니다', logout: '로그아웃시켰습니다' };
  async function userAction(id, action) {
    if (CONFIRM[action] && !window.confirm(CONFIRM[action])) return;
    const r = await post(`users/${id}/${action}`);
    if (!r.ok) { toast(err(r), 'bad'); return; }
    if (action === 'temp-password') { $('tempPw').textContent = r.data.tempPassword; $('tempDlg').showModal(); }
    else toast(DONE[action]);
    show(view);
  }

  async function rooms() {
    const r = await get('rooms');
    if (!r.ok) { main.innerHTML = `<p class="empty">${esc(err(r))}</p>`; return; }
    const list = r.data.rooms;
    const ST = { waiting: '대기 중', playing: '진행 중', paused: '일시정지' };
    main.innerHTML = `<h2>방 관리</h2>` + (list.length ? `<table class="admin-table"><thead><tr><th>방</th><th>방장</th><th>상태</th><th>방식</th><th>사람 / 좌석</th><th>접속</th><th>핸드</th><th>만든 시각</th><th></th></tr></thead><tbody>
      ${list.map((x) => `<tr><td><b>${esc(x.name)}</b></td><td>${esc(x.hostNickname)}</td><td>${ST[x.status] || esc(x.status)}</td><td>${x.mode === 'cash' ? '캐시' : '토너먼트'}</td>
        <td>${x.humans} / ${x.numSeats}</td><td>${x.members}</td><td>${x.handNo || 0}</td><td class="small">${fmtTime(x.createdAt)}</td>
        <td class="acts"><button class="danger" data-room="${esc(x.id)}">강제 종료</button></td></tr>`).join('')}</tbody></table>`
      : '<p class="empty">열린 방이 없습니다.</p>');
  }

  let auditFilter = { event: '', user: '' };
  let auditOldest = 0;
  async function audit(more) {
    const qs = `event=${encodeURIComponent(auditFilter.event)}&user=${encodeURIComponent(auditFilter.user)}&limit=100${more ? '&before=' + auditOldest : ''}`;
    const r = await get('audit?' + qs);
    if (!r.ok) { main.innerHTML = `<p class="empty">${esc(err(r))}</p>`; return; }
    const ev = r.data.events;
    if (ev.length) auditOldest = ev[ev.length - 1].id;
    const rows = ev.map((l) => {
      const detail = l.detail ? Object.entries(l.detail).map(([k, v]) => `${esc(k)}=${esc(typeof v === 'object' ? JSON.stringify(v) : v)}`).join(' ') : '';
      const bad = ['login_fail', 'login_locked', 'rate_limited', 'admin_denied', 'ban'].includes(l.event);
      return `<tr><td class="small">${fmtTime(l.at)}</td><td>${bad ? '⚠ ' : ''}${esc(EVENT_KO[l.event] || l.event)}</td>
        <td>${l.actor ? `<a href="#" data-uf="${l.actor.id}">${esc(l.actor.nickname || '#' + l.actor.id)}</a>` : '-'}</td>
        <td>${l.target ? `<a href="#" data-uf="${l.target.id}">${esc(l.target.nickname || '#' + l.target.id)}</a>` : '-'}</td>
        <td class="small muted">${esc(l.ip || '')}</td><td class="small muted">${detail}</td></tr>`;
    }).join('');
    const html = rows || (more ? '' : '<tr><td colspan="6" class="muted">기록이 없습니다.</td></tr>');
    if (more) { $('auditBody').insertAdjacentHTML('beforeend', html); }
    else {
      main.innerHTML = `<h2>보안 로그</h2>
        <form class="admin-filters" id="auditFilter">
          <select name="event"><option value="">모든 이벤트</option>${Object.entries(EVENT_KO).map(([k, v]) => `<option value="${k}" ${k === auditFilter.event ? 'selected' : ''}>${v}</option>`).join('')}</select>
          ${auditFilter.user ? `<span class="chip">회원 #${esc(auditFilter.user)} <button type="button" class="x" id="auditClearUser">×</button></span>` : ''}
          <button>조회</button><span class="muted small">IP는 대역만 표시 · 1년 보관</span>
        </form>
        <table class="admin-table"><thead><tr><th>시각</th><th>이벤트</th><th>한 사람</th><th>대상</th><th>IP</th><th>내용</th></tr></thead><tbody id="auditBody">${html}</tbody></table>
        <p id="auditMore"></p>`;
      const f = $('auditFilter');
      f.onsubmit = (e) => { e.preventDefault(); auditFilter.event = f.event.value; audit(false); };
      if ($('auditClearUser')) $('auditClearUser').onclick = () => { auditFilter.user = ''; audit(false); };
    }
    $('auditMore').innerHTML = ev.length === 100 ? '<button id="auditMoreBtn">더 보기</button>' : '';
    if ($('auditMoreBtn')) $('auditMoreBtn').onclick = () => audit(true);
  }

  function account() {
    main.innerHTML = `<h2>내 계정</h2>
      <p class="muted small">${esc(me.nickname)} (${esc(me.loginId)}) · 관리자 세션은 12시간 뒤 만료됩니다. 비밀번호를 잊으면 서버에서 <code>node server/admin.js reset-admin</code> 으로 재설정합니다.</p>
      <form id="pwForm" class="auth-form" style="max-width:360px">
        <label>현재 비밀번호 <input name="current" type="password" autocomplete="current-password" required maxlength="200"></label>
        <label>새 비밀번호 <span class="muted small">16자 이상 권장</span><input name="next" type="password" autocomplete="new-password" required minlength="10" maxlength="200"></label>
        <label>새 비밀번호 확인 <input name="next2" type="password" autocomplete="new-password" required minlength="10" maxlength="200"></label>
        <button class="primary">비밀번호 변경</button>
      </form>
      <p class="muted small">2단계 인증(TOTP)은 다음 버전에서 추가 예정입니다.</p>`;
    $('pwForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      if (f.next.value !== f.next2.value) { toast('새 비밀번호 확인이 일치하지 않습니다', 'bad'); return; }
      const r = await Api.changePassword(f.current.value, f.next.value);
      if (!r.ok) { toast(err(r), 'bad'); return; }
      f.reset();
      toast('비밀번호를 바꿨습니다. 다른 기기의 세션은 모두 끊겼습니다.');
    };
  }

  /* ───── 이벤트 (위임) ───── */
  document.addEventListener('click', (e) => {
    const t = e.target.closest('button, a');
    if (!t) return;
    if (t.dataset.view) show(t.dataset.view);
    else if (t.dataset.go) show(t.dataset.go);
    else if (t.dataset.u && t.dataset.a) userAction(+t.dataset.u, t.dataset.a);
    else if (t.dataset.room) {
      if (!window.confirm('이 방을 강제로 닫을까요? 방에 있는 모든 사람이 나가게 됩니다.')) return;
      post(`rooms/${t.dataset.room}/close`).then((r) => { toast(r.ok ? '방을 닫았습니다' : err(r), r.ok ? '' : 'bad'); rooms(); });
    } else if (t.dataset.uf) { e.preventDefault(); auditFilter.user = t.dataset.uf; audit(false); }
  });
  $('tempClose').onclick = () => { $('tempPw').textContent = ''; $('tempDlg').close(); };
  $('tempDlg').addEventListener('close', () => { $('tempPw').textContent = ''; });
  $('tempCopy').onclick = async () => { try { await navigator.clipboard.writeText($('tempPw').textContent); toast('복사했습니다'); } catch (e2) { toast('직접 선택해서 복사하세요', 'bad'); } };
  $('adminLogout').onclick = async () => { await Api.logout(); location.href = 'login.html'; };

  /* ───── 시작 ───── */
  (async () => {
    const r = await Api.me();
    if (r.status === 401) return goLogin();
    if (!r.ok || r.data.user.role !== 'admin') { location.replace('index.html'); return; }
    me = r.data.user;
    $('adminWho').textContent = me.nickname;
    show('dash');
  })();
})();
