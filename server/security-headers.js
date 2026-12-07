'use strict';
/* 보안 헤더 — 개발 서버(Node)와 운영 Caddy 가 같은 값을 쓰도록 한 곳에 둔다 (기획서 §5-5)
 *
 * CSP 메모
 * - 스크립트는 같은 출처 파일만 (인라인 스크립트·eval 없음 → 'unsafe-inline' 불필요)
 * - 스타일 'unsafe-inline': 화면 코드가 좌석 위치·타이머 막대에 style="left:…" 속성을 쓴다.
 *   (style-src-attr 만 여는 방식은 일부 Safari 에서 지원이 불확실해 호환성을 택함. 스크립트 실행과는 무관)
 * - connect-src: 일부 브라우저가 'self' 를 ws/wss 로 확장하지 않으므로 현재 호스트의 ws/wss 를 명시
 */
function csp(host) {
  const ws = host ? ` ws://${host} wss://${host}` : '';
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${ws}`,
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');
}

const HOST_RE = /^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;

/* host: 요청의 Host 헤더 (형식이 맞을 때만 CSP 에 넣음), hsts: HTTPS 운영일 때만 */
function securityHeaders(host, { hsts = false } = {}) {
  const h = {
    'Content-Security-Policy': csp(HOST_RE.test(host || '') ? host : ''),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  if (hsts) h['Strict-Transport-Security'] = 'max-age=31536000';
  return h;
}

module.exports = { securityHeaders, csp };
