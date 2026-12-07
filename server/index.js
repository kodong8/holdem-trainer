'use strict';
/* 멀티플레이 서버 진입점: HTTP(인증 API, Caddy forward_auth) + WebSocket(/ws)
 *
 * 환경 변수
 *   PORT=3001  HOST=127.0.0.1         수신 주소 (운영은 Caddy 뒤 127.0.0.1 전용)
 *   HOLDEM_DB=/var/lib/holdem/holdem.db
 *   ALLOWED_ORIGINS=https://3-37-220-84.sslip.io   (쉼표 구분)
 *   COOKIE_SECURE=1   TRUST_PROXY=1     운영 기본값. 로컬 개발은 HOLDEM_DEV=1 로 둘 다 끔
 *   HOLDEM_DEV=1                        개발 모드: 정적 파일도 직접 서빙, http://localhost 허용
 *
 * HTTP
 *   POST /api/auth/signup   {loginId, password, nickname}  → 201 (승인 대기)
 *   POST /api/auth/login    {loginId, password}            → 200 + 세션 쿠키, {user, csrf}
 *   POST /api/auth/logout                                  (CSRF)
 *   GET  /api/auth/me                                      → {user, csrf}
 *   POST /api/auth/password {current, next}                (CSRF) → 새 세션 쿠키
 *   GET  /api/me/stats                                     → 내 누적 통계
 *   /api/admin/*                                           관리자 API (server/admin-api.js)
 *   GET  /auth/check[?role=admin]                          → 204 / 401 / 403  (Caddy forward_auth 전용)
 *   GET  /healthz                                          → 200
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');
const { openDb } = require('./db');
const { Auth, publicUser } = require('./auth');
const { Store } = require('./store');
const { Hub } = require('./hub');
const { createAdminApi } = require('./admin-api');
const { securityHeaders } = require('./security-headers');
const { RateLimiter, LIMITS, MAX_WS_PER_IP, MAX_WS_PER_USER } = require('./ratelimit');
const { MAX_MSG_BYTES } = require('./protocol');

const ROOT = path.join(__dirname, '..');
const MAX_BODY = 8 * 1024;

function loadConfig(env = process.env) {
  const dev = env.HOLDEM_DEV === '1';
  const port = Number(env.PORT) || 3001;
  const origins = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (dev && !origins.length) origins.push(`http://localhost:${port}`, `http://127.0.0.1:${port}`);
  return {
    dev, port, host: env.HOST || '127.0.0.1',
    dbFile: env.HOLDEM_DB || path.join(ROOT, 'data', dev ? 'holdem-dev.db' : 'holdem.db'),
    allowedOrigins: origins,
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === '1' : !dev,
    trustProxy: env.TRUST_PROXY ? env.TRUST_PROXY === '1' : !dev,
    serveStatic: dev,
  };
}

/* ───────── HTTP 유틸 ───────── */
function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sendJSON(res, status, body, headers = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  }, headers));
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('too_large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(Object.assign(new Error('bad_json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/* 개발 모드 정적 파일 (운영은 Caddy가 서빙). 서버 코드·데이터·문서는 막는다 */
const STATIC_BLOCK = ['/server', '/node_modules', '/data', '/tests', '/docs', '/deploy', '/.git', '/.github', '/.claude', '/package', '/CLAUDE.md'];
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (STATIC_BLOCK.some((p) => pathname === p || pathname.startsWith(p + '/') || pathname.startsWith(p + '.') || (p === '/package' && pathname.startsWith(p)))) return sendJSON(res, 404, { error: 'not_found' });
  const file = path.normalize(path.join(ROOT, pathname));
  if (!file.startsWith(ROOT + path.sep)) return sendJSON(res, 404, { error: 'not_found' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJSON(res, 404, { error: 'not_found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}

/* ───────── 서버 생성 (테스트에서도 사용) ───────── */
function createServer(cfg = loadConfig(), { db, log = (...a) => console.log(new Date().toISOString(), ...a), roomDeps } = {}) {
  db = db || openDb(cfg.dbFile, { log });
  const auth = new Auth(db, { log });
  const store = new Store(db);
  const hub = new Hub({ store, auth, log, roomDeps });
  const adminApi = createAdminApi({ auth, hub, db });
  const limiter = new RateLimiter();
  // 요청 제한 발동을 보안 로그에 남김 (같은 IP·종류는 10분에 한 번만 — 공격 중 로그 폭주 방지)
  const rlLogged = new Map();
  const limited = (kind, ip) => {
    const key = kind + ':' + ip, t = Date.now();
    if ((rlLogged.get(key) || 0) > t - 600_000) return;
    rlLogged.set(key, t);
    if (rlLogged.size > 5000) rlLogged.clear();
    auth.audit('rate_limited', { ip, detail: { kind } });
  };
  const COOKIE = cfg.cookieSecure ? '__Host-hs' : 'hs';
  const wsPerIp = new Map();

  const clientIp = (req) => {
    if (cfg.trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',').pop().trim();
    return req.socket.remoteAddress || '';
  };
  const originOk = (req) => {
    const o = req.headers.origin;
    return !!o && cfg.allowedOrigins.includes(o);
  };
  const sessionCookie = (token, expiresAt) => {
    const maxAge = token ? Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)) : 0;
    return `${COOKIE}=${token || ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${cfg.cookieSecure ? '; Secure' : ''}`;
  };
  const getSession = (req) => auth.validateSession(parseCookies(req.headers.cookie)[COOKIE]);

  async function handleApi(req, res, url) {
    const ip = clientIp(req);
    if (!limiter.hit('api:' + ip, ...LIMITS.apiPerIp)) { limited('api', ip); return sendJSON(res, 429, { error: 'rate_limited' }); }
    const route = req.method + ' ' + url.pathname;
    if (route === 'GET /api/auth/me') {
      const s = getSession(req);
      if (!s) return sendJSON(res, 401, { error: 'unauthenticated' });
      return sendJSON(res, 200, { user: publicUser(s.user), csrf: s.session.csrf_token });
    }
    if (route === 'GET /api/me/stats') {
      const s = getSession(req);
      if (!s) return sendJSON(res, 401, { error: 'unauthenticated' });
      return sendJSON(res, 200, store.userStats(s.user.id));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/admin/')) {
      const s = getSession(req);
      if (!s) return sendJSON(res, 401, { error: 'unauthenticated' });
      const r = await adminApi.handle('GET', url.pathname, url, s, null, ip);
      return sendJSON(res, r.status, r.body);
    }
    if (req.method !== 'POST') return sendJSON(res, 404, { error: 'not_found' });
    // 상태를 바꾸는 요청: 허용된 Origin + JSON 본문만 (교차 출처 폼 전송 차단)
    if (!originOk(req)) return sendJSON(res, 403, { error: 'bad_origin' });
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJSON(res, 415, { error: 'json_required' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJSON(res, e.status || 400, { error: e.message }); }
    const ua = req.headers['user-agent'];

    if (route === 'POST /api/auth/signup') {
      if (!limiter.hit('signup:' + ip, ...LIMITS.signupPerIp)) { limited('signup', ip); return sendJSON(res, 429, { error: 'rate_limited' }); }
      const r = await auth.signup(body, ip);
      return r.error ? sendJSON(res, r.error === 'taken' ? 409 : 400, { error: r.error }) : sendJSON(res, 201, { user: r.user });
    }
    if (route === 'POST /api/auth/login') {
      if (!limiter.hit('login:' + ip, ...LIMITS.loginPerIp)) { limited('login', ip); return sendJSON(res, 429, { error: 'rate_limited' }); }
      const r = await auth.login(body, ip, ua);
      if (r.error) return sendJSON(res, r.error === 'locked' ? 423 : r.error.startsWith('account_') ? 403 : 401, { error: r.error, retryAt: r.retryAt });
      return sendJSON(res, 200, { user: r.user, csrf: r.csrf }, { 'Set-Cookie': sessionCookie(r.token, r.expiresAt) });
    }
    // 이하 로그인 + CSRF 필요
    const s = getSession(req);
    if (!s) return sendJSON(res, 401, { error: 'unauthenticated' });
    if (req.headers['x-csrf-token'] !== s.session.csrf_token) return sendJSON(res, 403, { error: 'bad_csrf' });
    if (route === 'POST /api/auth/logout') {
      auth.logout(parseCookies(req.headers.cookie)[COOKIE]);
      hub.revokeUser(s.user.id);
      return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(null) });
    }
    if (route === 'POST /api/auth/password') {
      if (!limiter.hit('pw:' + s.user.id, ...LIMITS.pwChangePerUser)) { limited('password', ip); return sendJSON(res, 429, { error: 'rate_limited' }); }
      const r = await auth.changePassword(s.user.id, body.current, body.next, ua);
      if (r.error) return sendJSON(res, r.error === 'invalid_credentials' ? 401 : 400, { error: r.error });
      return sendJSON(res, 200, { ok: true, csrf: r.csrf }, { 'Set-Cookie': sessionCookie(r.token, r.expiresAt) });
    }
    if (url.pathname.startsWith('/api/admin/')) {
      const r = await adminApi.handle('POST', url.pathname, url, s, body, ip);
      return sendJSON(res, r.status, r.body);
    }
    return sendJSON(res, 404, { error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    for (const [k, v] of Object.entries(securityHeaders(req.headers.host, { hsts: cfg.cookieSecure }))) res.setHeader(k, v);
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return sendJSON(res, 200, { ok: true });
    if (url.pathname === '/auth/check') {
      const s = getSession(req);
      if (!s) return sendJSON(res, 401, { error: 'unauthenticated' });
      if (url.searchParams.get('role') === 'admin' && s.user.role !== 'admin') return sendJSON(res, 403, { error: 'forbidden' });
      return sendJSON(res, 204);
    }
    if (url.pathname.startsWith('/api/')) {
      return handleApi(req, res, url).catch((e) => { log('API 오류', e.stack || e.message); if (!res.headersSent) sendJSON(res, 500, { error: 'server_error' }); });
    }
    if (cfg.serveStatic && req.method === 'GET') {
      let p = decodeURIComponent(url.pathname);
      // 관리자 화면 파일은 관리자에게만 (운영에서는 Caddy forward_auth ?role=admin 이 같은 일을 함)
      if (p === '/admin' || p === '/admin/') p = '/admin.html';
      if (p === '/admin.html' || p === '/js/admin.js') {
        const s = getSession(req);
        if (!s) { res.writeHead(302, { Location: '/login.html?next=' + encodeURIComponent('/admin.html') }); return res.end(); }
        if (s.user.role !== 'admin') return sendJSON(res, 404, { error: 'not_found' });
      }
      return serveStatic(req, res, p);
    }
    return sendJSON(res, 404, { error: 'not_found' });
  });

  // 느린 요청으로 연결을 붙잡는 공격 완화 (운영은 Caddy 가 앞에서 한 번 더 막음)
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  /* ───────── WebSocket ───────── */
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG_BYTES });
  let connSeq = 0;
  server.on('upgrade', (req, socket, head) => {
    const reject = (code, msg) => { socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return reject(404, 'Not Found');
    const ip = clientIp(req);
    if (!originOk(req)) return reject(403, 'Forbidden');
    if (!limiter.hit('wsconn:' + ip, ...LIMITS.wsConnectPerIp)) { limited('ws', ip); return reject(429, 'Too Many Requests'); }
    if ((wsPerIp.get(ip) || 0) >= MAX_WS_PER_IP) return reject(429, 'Too Many Requests');
    const token = parseCookies(req.headers.cookie)[COOKIE];
    const s = auth.validateSession(token);
    if (!s) return reject(401, 'Unauthorized');
    if (s.user.must_change_password) return reject(403, 'Forbidden');
    if (hub.connCount(s.user.id) >= MAX_WS_PER_USER) return reject(429, 'Too Many Requests');
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsPerIp.set(ip, (wsPerIp.get(ip) || 0) + 1);
      const conn = {
        id: ++connSeq, ip, token, user: { id: s.user.id, nickname: s.user.nickname, role: s.user.role }, roomId: null, alive: true,
        send(obj) {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (ws.bufferedAmount > 1024 * 1024) { ws.terminate(); return; }   // 너무 느린 클라이언트
          ws.send(JSON.stringify(obj));
        },
        close(code, reason) { try { ws.close(code, reason); } catch (e) { ws.terminate(); } },
      };
      ws.on('message', (data, isBinary) => { if (isBinary) return conn.send({ t: 'error', code: 'bad_message' }); hub.handle(conn, data); });
      ws.on('pong', () => { conn.alive = true; });
      ws.on('close', () => {
        hub.disconnect(conn);
        const n = (wsPerIp.get(ip) || 1) - 1;
        if (n > 0) wsPerIp.set(ip, n); else wsPerIp.delete(ip);
      });
      ws.on('error', () => {});
      ws.conn = conn;
      hub.connect(conn);
    });
  });

  // 30초마다: 응답 없는 연결 정리 + 세션 만료·폐기 확인
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const c = ws.conn;
      if (!c) continue;
      if (!c.alive || !auth.validateSession(c.token)) { ws.terminate(); continue; }
      c.alive = false;
      ws.ping();
    }
  }, 30_000);
  heartbeat.unref();
  const purge = setInterval(() => { try { auth.purge(); } catch (e) { log('정리 작업 실패', e.message); } }, 24 * 3600_000);
  purge.unref();

  const restored = hub.restore();

  return {
    server, hub, auth, store, db, cfg, restored,
    listen() { return new Promise((r) => server.listen(cfg.port, cfg.host, () => r(server.address()))); },
    async close() {
      clearInterval(heartbeat); clearInterval(purge);
      hub.shutdown(); limiter.stop();
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => server.close(r));
      db.close();
    },
  };
}

if (require.main === module) {
  const cfg = loadConfig();
  if (!cfg.dev && !cfg.allowedOrigins.length) { console.error('ALLOWED_ORIGINS 가 필요합니다 (운영)'); process.exit(1); }
  const app = createServer(cfg);
  app.listen().then((addr) => {
    console.log(`holdem server ${cfg.dev ? '[개발]' : ''} http://${addr.address}:${addr.port}  db=${cfg.dbFile}  복구된 방=${app.restored}`);
  });
  const stop = () => { console.log('종료 중…'); app.close().then(() => process.exit(0)); setTimeout(() => process.exit(1), 5000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = { createServer, loadConfig, parseCookies };
