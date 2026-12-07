'use strict';
/* SQLite 연결 + 마이그레이션 실행기 (docs/DB_SCHEMA.md §6)
 * - 적용 버전은 PRAGMA user_version (= 마지막으로 적용한 마이그레이션 번호)
 * - 파일마다 트랜잭션 하나. 기존 DB에 적용하기 전에 자동 백업
 * - 파일 첫 줄이 "-- foreign_keys=off" 이면 그 파일은 외래 키 검사를 끄고 적용 (테이블 재생성용)
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

function listMigrations() {
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => ({ version: Number(f.slice(0, 3)), file: f }));
}

function userVersion(db) { return db.prepare('PRAGMA user_version').get().user_version; }

function migrate(db, dbFile, log = () => {}) {
  const current = userVersion(db);
  const pending = listMigrations().filter((m) => m.version > current);
  if (!pending.length) return { from: current, to: current, applied: [] };
  if (dbFile !== ':memory:' && current > 0) {
    const bak = `${dbFile}.bak-v${current}-${Date.now()}`;
    db.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`);
    log(`DB 백업: ${bak}`);
  }
  for (const m of pending) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, m.file), 'utf8');
    const fkOff = /^--\s*foreign_keys=off/i.test(sql);
    if (fkOff) db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      if (fkOff) {
        const bad = db.prepare('PRAGMA foreign_key_check').all();
        if (bad.length) throw new Error(`외래 키 위반 ${bad.length}건`);
      }
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`마이그레이션 ${m.file} 실패: ${e.message}`);
    } finally {
      if (fkOff) db.exec('PRAGMA foreign_keys = ON');
    }
    log(`마이그레이션 적용: ${m.file}`);
  }
  return { from: current, to: pending[pending.length - 1].version, applied: pending.map((m) => m.file) };
}

function openDb(dbFile, { log } = {}) {
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout = 5000');
  if (dbFile !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, dbFile, log);
  return db;
}

// 트랜잭션 헬퍼 (중첩 호출 시 바깥 트랜잭션에 합류)
function tx(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

module.exports = { openDb, migrate, tx, listMigrations, userVersion };
