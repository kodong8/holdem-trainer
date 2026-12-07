/* 서버 통신: 인증 API(fetch) + WebSocket 연결(자동 재연결) + 오류 메시지
 * 같은 출처로만 통신한다 (운영: Caddy, 개발: npm run dev)
 */
(function (root) {
  'use strict';
  const H = (root.Holdem = root.Holdem || {});

  const ERRORS = {
    // 인증
    invalid_login_id: '아이디는 영문 소문자·숫자 4~20자입니다.',
    invalid_nickname: '닉네임은 한글·영문·숫자·_ 2~12자입니다.',
    password_too_short: '비밀번호는 10자 이상이어야 합니다.',
    password_too_long: '비밀번호가 너무 깁니다.',
    password_same_as_id: '비밀번호를 아이디와 다르게 정해 주세요.',
    password_unchanged: '새 비밀번호가 지금과 같습니다.',
    taken: '이미 사용 중인 아이디 또는 닉네임입니다.',
    signup_closed: '지금은 가입 신청을 받을 수 없습니다. 관리자에게 문의하세요.',
    invalid_credentials: '아이디 또는 비밀번호가 올바르지 않습니다.',
    locked: '로그인 실패가 반복되어 잠시 잠겼습니다. 15분 뒤 다시 시도하세요.',
    account_pending: '관리자 승인 대기 중입니다. 승인되면 로그인할 수 있습니다.',
    account_rejected: '가입 신청이 거절되었습니다.',
    account_banned: '이용이 정지된 계정입니다.',
    unauthenticated: '로그인이 필요합니다.',
    bad_csrf: '보안 토큰이 만료되었습니다. 새로고침해 주세요.',
    bad_origin: '허용되지 않은 접근입니다.',
    rate_limited: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.',
    // 방
    room_not_found: '방을 찾을 수 없습니다. 링크를 확인하거나 방이 닫혔는지 확인하세요.',
    room_closed: '닫힌 방입니다.',
    room_locked: '방장이 신규 입장을 막아 두었습니다.',
    kicked: '이 방에서 내보내졌습니다.',
    not_in_room: '방에 들어가 있지 않습니다.',
    not_host: '방장만 할 수 있습니다.',
    bad_state: '지금은 할 수 없는 동작입니다.',
    already_seated: '이미 좌석에 앉아 있습니다.',
    seated_elsewhere: '다른 방에 좌석이 있습니다. 그 방에서 먼저 일어나세요.',
    seat_taken: '이미 차 있는 좌석입니다.',
    bad_seat: '없는 좌석입니다.',
    seat_occupied: '사람이 앉은 좌석이 있어서 인원을 줄일 수 없습니다.',
    bad_seats: '좌석 설정이 올바르지 않습니다.',
    tournament_started: '토너먼트가 시작되어 관전만 할 수 있습니다.',
    no_humans: '좌석에 앉은 사람이 한 명 이상 있어야 시작할 수 있습니다.',
    not_seated: '좌석에 앉아 있지 않습니다.',
    no_game: '진행 중인 게임이 없습니다.',
    not_your_turn: '내 차례가 아닙니다.',
    stale: '이미 지나간 액션입니다.',
    bad_amount: '금액이 올바르지 않습니다.',
    illegal_action: '규칙상 할 수 없는 액션입니다.',
    bad_target: '대상이 올바르지 않습니다.',
    invalid_name: '방 이름은 1~20자, 특수문자(< > " \' & `) 없이 정해 주세요.',
    bad_config: '방 설정 값이 범위를 벗어났습니다.',
    too_many_rooms: '서버의 방이 가득 찼습니다.',
    host_room_limit: '방은 한 사람당 3개까지 만들 수 있습니다.',
    server_error: '서버 오류가 발생했습니다.',
  };
  const errorText = (code) => ERRORS[code] || `오류가 발생했습니다 (${code})`;

  /* ───── 인증 API ───── */
  const Api = {
    csrf: null,
    async req(method, path, body) {
      const opt = { method, credentials: 'same-origin', headers: {} };
      if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
      if (method !== 'GET' && Api.csrf) opt.headers['X-CSRF-Token'] = Api.csrf;
      let r;
      try { r = await fetch(path, opt); } catch (e) { return { status: 0, ok: false, data: { error: 'network' } }; }
      let data = {};
      try { data = await r.json(); } catch (e) { /* 본문 없음 */ }
      if (data && data.csrf) Api.csrf = data.csrf;
      return { status: r.status, ok: r.ok, data };
    },
    me() { return Api.req('GET', '/api/auth/me'); },
    login(loginId, password) { return Api.req('POST', '/api/auth/login', { loginId, password }); },
    signup(loginId, password, nickname) { return Api.req('POST', '/api/auth/signup', { loginId, password, nickname }); },
    logout() { return Api.req('POST', '/api/auth/logout', {}); },
    changePassword(current, next) { return Api.req('POST', '/api/auth/password', { current, next }); },
    myStats() { return Api.req('GET', '/api/me/stats'); },
  };

  /* 로그인 페이지로 보내기 (돌아올 경로를 같은 출처 경로로만 전달) */
  function goLogin() {
    const next = location.pathname + location.search;
    location.href = 'login.html?next=' + encodeURIComponent(next);
  }

  /* ───── WebSocket 연결 ───── */
  class Connection {
    constructor({ onMessage, onStatus }) {
      this.onMessage = onMessage;
      this.onStatus = onStatus || (() => {});
      this.ws = null;
      this.attempts = 0;
      this.closedByUser = false;
      this.everOpened = false;
      this.timer = null;
    }
    url() { return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws'; }
    connect() {
      this.closedByUser = false;
      this.onStatus(this.everOpened ? 'reconnecting' : 'connecting');
      const ws = (this.ws = new WebSocket(this.url()));
      ws.onopen = () => { this.attempts = 0; this.everOpened = true; this.onStatus('open'); };
      ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (err) { return; } this.onMessage(m); };
      ws.onclose = async (e) => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (this.closedByUser) return this.onStatus('closed');
        if (e.code === 4001) return this.onStatus('revoked');
        // 업그레이드 거부(로그인 만료 등)는 브라우저가 코드 1006 으로만 알려줌 → 로그인 상태 확인
        const me = await Api.me();
        if (me.status === 401) return this.onStatus('unauthenticated');
        this.attempts++;
        const delay = Math.min(15000, 500 * 2 ** Math.min(this.attempts, 5));
        this.onStatus('reconnecting', delay);
        this.timer = setTimeout(() => this.connect(), delay);
      };
    }
    send(obj) {
      if (!this.ws || this.ws.readyState !== 1) return false;
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    close() { this.closedByUser = true; clearTimeout(this.timer); if (this.ws) this.ws.close(1000); }
  }

  H.Net = { Api, Connection, errorText, goLogin, ERRORS };
})(typeof window !== 'undefined' ? window : globalThis);
