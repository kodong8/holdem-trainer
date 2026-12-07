/* 로그인 · 가입 신청 · (임시 비밀번호) 비밀번호 변경 */
(function () {
  'use strict';
  const { Api, errorText } = window.Holdem.Net;
  const $ = (id) => document.getElementById(id);
  const qs = new URLSearchParams(location.search);

  // 돌아갈 주소: 같은 사이트의 상대 경로만 허용 (외부 주소로 보내는 오픈 리다이렉트 방지)
  function nextUrl() {
    const n = qs.get('next') || '';
    if (/^\/[A-Za-z0-9._\-/]*(\?[A-Za-z0-9=&_\-.%]*)?$/.test(n) && !n.startsWith('//') && !n.includes('login.html')) return n;
    return 'index.html';
  }
  function msg(text, ok) { const el = $('authMsg'); el.textContent = text || ''; el.classList.toggle('ok', !!ok); }
  function show(view) {
    for (const v of ['login', 'signup', 'change']) $(v + 'Form').classList.toggle('hidden', v !== view);
    $('authTabs').classList.toggle('hidden', view === 'change');
    document.querySelectorAll('#authTabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    msg('');
    const first = $(view + 'Form').querySelector('input');
    if (first) first.focus();
  }
  function busy(form, on) { form.querySelectorAll('button, input').forEach((el) => { el.disabled = on; }); }
  const errMsg = (r) => (r.status === 0 ? '서버에 연결할 수 없습니다.' : errorText((r.data && r.data.error) || 'server_error'));

  document.querySelectorAll('#authTabs button').forEach((b) => { b.onclick = () => show(b.dataset.view); });

  $('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    busy(f, true);
    const r = await Api.login(f.loginId.value.trim(), f.password.value);
    busy(f, false);
    if (!r.ok) { msg(errMsg(r)); f.password.value = ''; f.password.focus(); return; }
    if (r.data.user.mustChangePassword) { f.reset(); show('change'); return; }
    location.replace(nextUrl());
  };

  $('signupForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.password.value !== f.password2.value) { msg('비밀번호 확인이 일치하지 않습니다.'); return; }
    busy(f, true);
    const r = await Api.signup(f.loginId.value.trim(), f.password.value, f.nickname.value.trim());
    busy(f, false);
    if (!r.ok) { msg(errMsg(r)); return; }
    f.reset();
    show('login');
    msg('가입 신청이 접수되었습니다. 관리자가 승인하면 로그인할 수 있습니다.', true);
  };

  $('changeForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.next.value !== f.next2.value) { msg('새 비밀번호 확인이 일치하지 않습니다.'); return; }
    busy(f, true);
    if (!Api.csrf) await Api.me();
    const r = await Api.changePassword(f.current.value, f.next.value);
    busy(f, false);
    if (!r.ok) { msg(errMsg(r)); return; }
    location.replace(nextUrl());
  };

  // 이미 로그인되어 있으면 바로 이동 (임시 비밀번호면 변경 화면)
  Api.me().then((r) => {
    if (!r.ok) return show('login');
    if (r.data.user.mustChangePassword || qs.has('change')) return show('change');
    location.replace(nextUrl());
  });
})();
