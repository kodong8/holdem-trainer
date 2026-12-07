#!/usr/bin/env node
'use strict';
/* 관리자 CLI (서버에서 직접 실행) — 기획서 §5-2
 *
 *   node server/admin.js create-admin            처음 관리자 계정 만들기 (관리자는 1명만)
 *   node server/admin.js reset-admin <아이디>     관리자 비밀번호 재설정 (모든 세션 폐기)
 *   node server/admin.js status                  계정 수·승인 대기 수 확인
 *
 * 비밀번호는 명령 인자로 받지 않는다 (셸 기록·프로세스 목록에 남지 않도록).
 * 터미널에서는 화면에 표시되지 않게 입력받고, --password-stdin 이면 표준 입력 첫 줄에서 읽는다.
 * DB 경로: HOLDEM_DB (없으면 data/holdem.db, HOLDEM_DEV=1 이면 data/holdem-dev.db)
 * 운영: sudo -u holdem HOLDEM_DB=/var/lib/holdem/holdem.db node server/admin.js create-admin
 */
// node:sqlite 실험 기능 경고는 CLI 화면을 어지럽히므로 숨김 (다른 경고는 그대로)
const emitWarning = process.emitWarning;
process.emitWarning = function (w, ...rest) { if (String(w && w.message || w).includes('SQLite')) return; return emitWarning.call(process, w, ...rest); };
const readline = require('node:readline');
const { openDb } = require('./db');
const { Auth } = require('./auth');
const { loadConfig } = require('./index');

const ERR = {
  admin_exists: '관리자가 이미 있습니다. 비밀번호를 잊었다면 reset-admin 을 쓰세요.',
  invalid_login_id: '아이디는 영문 소문자·숫자 4~20자입니다.',
  invalid_nickname: '닉네임은 한글·영문·숫자·_ 2~12자입니다.',
  password_too_short: '비밀번호는 10자 이상이어야 합니다. (관리자는 16자 이상 권장)',
  password_too_long: '비밀번호가 너무 깁니다.',
  password_same_as_id: '비밀번호를 아이디와 다르게 정해 주세요.',
  taken: '이미 사용 중인 아이디 또는 닉네임입니다.',
  not_found: '해당 아이디의 관리자 계정이 없습니다.',
};

/* 표시 없이 한 줄 입력 (TTY) */
function askHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(prompt)) process.stdout.write(prompt); };
    rl.question(prompt, (v) => { rl.close(); process.stdout.write('\n'); resolve(v); });
  });
}
function ask(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (v) => { rl.close(); resolve(v.trim()); });
  });
}
function readStdinLine() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { buf += d; });
    process.stdin.on('end', () => resolve(buf.split(/\r?\n/)[0]));
  });
}

async function readPassword(fromStdin) {
  if (fromStdin) return readStdinLine();
  if (!process.stdin.isTTY) throw new Error('터미널에서 실행하거나 --password-stdin 을 쓰세요.');
  const a = await askHidden('새 비밀번호 (16자 이상 권장, 화면에 표시되지 않음): ');
  const b = await askHidden('비밀번호 확인: ');
  if (a !== b) throw new Error('비밀번호 확인이 일치하지 않습니다.');
  return a;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const fromStdin = rest.includes('--password-stdin');
  const args = rest.filter((x) => !x.startsWith('--'));
  const opt = (name) => { const i = rest.indexOf('--' + name); return i >= 0 ? rest[i + 1] : undefined; };
  if ((cmd === 'create-admin' || cmd === 'reset-admin') && !fromStdin && !process.stdin.isTTY) {
    throw new Error('입력을 받을 수 있는 터미널에서 직접 실행하세요. (Claude Code 의 ! 명령은 입력을 받을 수 없음)');
  }
  const cfg = loadConfig(process.env);
  const db = openDb(cfg.dbFile, { log: () => {} });
  const auth = new Auth(db);
  try {
    if (cmd === 'create-admin') {
      const loginId = opt('id') || (fromStdin ? '' : await ask('관리자 아이디 (영문 소문자·숫자 4~20자): '));
      const nickname = opt('nickname') || (fromStdin ? '관리자' : (await ask('닉네임 (게임에 표시, 기본값 관리자): ')) || '관리자');
      const password = await readPassword(fromStdin);
      const r = await auth.createAdmin({ loginId, password, nickname });
      if (r.error) throw new Error(ERR[r.error] || r.error);
      console.log(`관리자 계정을 만들었습니다: ${r.user.loginId} (${r.user.nickname})  db=${cfg.dbFile}`);
    } else if (cmd === 'reset-admin') {
      const loginId = args[0] || (fromStdin ? '' : await ask('관리자 아이디: '));
      const password = await readPassword(fromStdin);
      const r = await auth.resetAdminPassword(loginId, password);
      if (r.error) throw new Error(ERR[r.error] || r.error);
      console.log('관리자 비밀번호를 바꾸고 모든 세션을 끊었습니다.');
    } else if (cmd === 'status') {
      const rows = db.prepare('SELECT role, status, COUNT(*) AS n FROM users GROUP BY role, status').all();
      console.log(`db=${cfg.dbFile}`);
      if (!rows.length) console.log('계정 없음 — create-admin 으로 관리자를 만드세요.');
      for (const r of rows) console.log(`  ${r.role}/${r.status}: ${r.n}`);
    } else {
      console.log('사용법: node server/admin.js create-admin | reset-admin <아이디> | status   [--password-stdin]');
      process.exitCode = cmd ? 1 : 0;
    }
  } finally {
    db.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => { console.error('오류: ' + e.message); process.exit(1); });
}

module.exports = { main };
