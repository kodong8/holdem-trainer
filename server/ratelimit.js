'use strict';
/* 메모리 기반 고정 창 요청 제한. hit(key, limit, windowMs) → 허용이면 true */
class RateLimiter {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.buckets = new Map();
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }
  hit(key, limit, windowMs) {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b || t >= b.reset) { b = { count: 0, reset: t + windowMs }; this.buckets.set(key, b); }
    b.count++;
    return b.count <= limit;
  }
  sweep() { const t = this.now(); for (const [k, b] of this.buckets) if (t >= b.reset) this.buckets.delete(k); }
  stop() { clearInterval(this.sweeper); }
}

// 서비스 전반의 제한 값 (한곳에서 조정)
const LIMITS = {
  loginPerIp: [10, 60_000],               // IP당 분당 로그인 시도
  signupPerIp: [3, 24 * 3600_000],        // IP당 하루 가입 신청
  apiPerIp: [120, 60_000],                // IP당 분당 API 호출
  wsConnectPerIp: [30, 60_000],           // IP당 분당 WebSocket 연결 시도
  pwChangePerUser: [5, 15 * 60_000],   // 비밀번호 변경 시도 (세션 탈취 시 현재 비밀번호 추측 방지)
  wsMsgPerConn: [20, 1_000],              // 연결당 초당 메시지
};
const MAX_WS_PER_IP = 10;                 // IP당 동시 WebSocket 연결
const MAX_WS_PER_USER = 4;                // 사용자당 동시 WebSocket 연결 (탭 여러 개)

module.exports = { RateLimiter, LIMITS, MAX_WS_PER_IP, MAX_WS_PER_USER };
