# DB 스키마 — 온라인 멀티플레이 서버

> 상태: **구현됨** — `server/migrations/001_init.sql` (2026-12-07). 이 문서와 `server/migrations/`는 항상 일치해야 한다.
> 엔진: SQLite 3 (Node 24 내장 `node:sqlite`). 파일 하나: 운영 `/var/lib/holdem/holdem.db`, 스테이징 `/var/lib/holdem-dev/holdem.db`.

## 목차

1. [설계 원칙과 규칙](#1-설계-원칙과-규칙)
2. [ERD](#2-erd)
3. [테이블 명세](#3-테이블-명세)
4. [상태 전이](#4-상태-전이)
5. [쓰기 시점과 트랜잭션](#5-쓰기-시점과-트랜잭션)
6. [마이그레이션 절차 (스키마 변경 방법)](#6-마이그레이션-절차-스키마-변경-방법)
7. [변경 체크리스트](#7-변경-체크리스트)
8. [보관과 백업](#8-보관과-백업)
9. [향후 확장 후보](#9-향후-확장-후보)
10. [변경 이력](#10-변경-이력)

---

## 1. 설계 원칙과 규칙

| 항목 | 규칙 |
|---|---|
| 이름 | 테이블은 복수형 `snake_case` (`users`, `hand_actions`), 컬럼은 `snake_case` |
| 기본 키 | 보통 `id INTEGER PRIMARY KEY` (자동 증가). 외부에 노출되는 ID(방)만 난수 문자열 `TEXT` |
| 외래 키 | `<대상 단수>_id` (`user_id`, `room_id`). 연결할 때마다 `PRAGMA foreign_keys = ON` |
| 시각 | `INTEGER` 유닉스 **밀리초**(UTC). 컬럼 이름은 `*_at` |
| 참/거짓 | `INTEGER` 0/1. 컬럼 이름은 형용사나 상태 (`locked`, `shown`, `auto`) |
| 열거형 | `TEXT` + `CHECK(... IN (...))`. 값을 추가하려면 마이그레이션이 필요 (§6-3) |
| 칩 금액 | `INTEGER` (칩은 항상 정수, 소수 없음) |
| 카드 | `TEXT`, 공백으로 구분한 표준 표기 (`"As Kd"`, 보드 `"Qh Jh Th 2c 3d"`) |
| 유연한 설정 | 자주 바뀌고 조회 조건에 쓰지 않는 값은 `*_json` 컬럼에 둔다 (예: 방 설정). 조회나 조인에 쓰게 되면 컬럼으로 승격 |
| 비밀 값 | 원문을 저장하지 않는다. 비밀번호는 scrypt 해시, 세션 토큰은 SHA-256 해시 |
| 삭제 | 사용자, 방, 핸드는 지우지 않고 상태로 표시한다 (`status`, `closed_at`). 실제 삭제는 보관 정책(§8)에 따른 정리 작업만 |
| 연결 설정 | `journal_mode=WAL`, `busy_timeout=5000`, `foreign_keys=ON`, `synchronous=NORMAL` |

## 2. ERD

```mermaid
erDiagram
  users ||--o{ sessions : "로그인"
  users ||--o{ rooms : "방장"
  users ||--o{ room_seats : "착석"
  users ||--o{ hand_players : "참여"
  users ||--o{ audit_log : "행위자/대상"
  users |o--o{ users : "approved_by"
  rooms ||--|{ room_seats : "좌석"
  rooms ||--o{ hands : "핸드"
  hands ||--|{ hand_players : "참가자"
  hands ||--|{ hand_actions : "액션"
```

## 3. 테이블 명세

### 3-1. `users` — 회원

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | INTEGER | PK | |
| `login_id` | TEXT | NOT NULL, UNIQUE (`COLLATE NOCASE`) | 4~20자, 영문 소문자·숫자. 게임 화면에 노출하지 않음 |
| `nickname` | TEXT | NOT NULL, UNIQUE (`COLLATE NOCASE`) | 2~12자, 한글·영문·숫자·`_`. 게임 화면 표시용 |
| `password_hash` | TEXT | NOT NULL | `scrypt$N$r$p$<salt b64>$<hash b64>`. 파라미터를 문자열에 포함해 나중에 강도를 올려도 기존 해시를 검증할 수 있게 함 |
| `role` | TEXT | NOT NULL, CHECK IN (`admin`,`member`), 기본 `member` | 관리자는 1명(사용자 본인). CLI로만 생성 |
| `status` | TEXT | NOT NULL, CHECK IN (`pending`,`active`,`rejected`,`banned`), 기본 `pending` | §4-1 |
| `must_change_password` | INTEGER | NOT NULL, 기본 0 | 임시 비밀번호 발급 시 1 |
| `totp_secret` | TEXT | NULL | 관리자 2단계 인증용 (1차 미사용, 예약 컬럼) |
| `failed_logins` | INTEGER | NOT NULL, 기본 0 | 연속 실패 횟수. 성공하면 0 |
| `locked_until` | INTEGER | NULL | 로그인 잠금 해제 시각 (5회 실패 → 15분) |
| `signup_ip` | TEXT | NULL | 가입 IP의 /24 대역만 (예: `1.2.3.0/24`) |
| `approved_by` | INTEGER | NULL, FK → `users.id` | 승인/거절한 관리자 |
| `approved_at` | INTEGER | NULL | 승인/거절 시각 |
| `created_at` | INTEGER | NOT NULL | |
| `last_seen_at` | INTEGER | NULL | |

인덱스: `idx_users_status (status)`. 관리자 페이지의 승인 대기 목록 조회용.

### 3-2. `sessions` — 로그인 세션

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | INTEGER | PK | |
| `user_id` | INTEGER | NOT NULL, FK → `users.id` | |
| `token_hash` | TEXT | NOT NULL, UNIQUE | 쿠키 토큰(32바이트 난수)의 SHA-256 |
| `csrf_token` | TEXT | NOT NULL | 상태를 바꾸는 요청에 함께 보내야 하는 값 |
| `created_at` | INTEGER | NOT NULL | |
| `expires_at` | INTEGER | NOT NULL | 회원 30일(사용할 때마다 연장), 관리자 12시간 |
| `last_seen_at` | INTEGER | NOT NULL | |
| `revoked_at` | INTEGER | NULL | 로그아웃, 비밀번호 변경, 차단, 강제 로그아웃 |
| `user_agent` | TEXT | NULL | 앞 200자 |

인덱스: `idx_sessions_user (user_id)`.
유효한 세션 조건: `revoked_at IS NULL AND expires_at > now`이고, 해당 사용자가 `status='active'`.

### 3-3. `rooms` — 방

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | TEXT | PK | 128비트 난수, base64url 22자. 초대 링크에 들어감 |
| `host_user_id` | INTEGER | NOT NULL, FK → `users.id` | 방장 |
| `name` | TEXT | NOT NULL | 1~20자 |
| `status` | TEXT | NOT NULL, CHECK IN (`waiting`,`playing`,`paused`,`closed`) | §4-2 |
| `locked` | INTEGER | NOT NULL, 기본 0 | 1이면 신규 입장 차단 |
| `config_json` | TEXT | NOT NULL | 아래 "방 설정 JSON" |
| `level` | INTEGER | NOT NULL, 기본 0 | 체크포인트: 토너먼트 블라인드 레벨 |
| `button_seat` | INTEGER | NOT NULL, 기본 -1 | 체크포인트: 마지막 핸드의 버튼 |
| `hand_no` | INTEGER | NOT NULL, 기본 0 | 체크포인트: 마지막으로 끝난 핸드 번호 |
| `created_at` | INTEGER | NOT NULL | |
| `closed_at` | INTEGER | NULL | |

인덱스: `idx_rooms_status (status)`.

**방 설정 JSON (`config_json`)** — 키를 추가할 때는 서버의 기본값 병합으로 처리하므로 마이그레이션이 필요 없다 (§6-2).

```json
{
  "v": 1,
  "numSeats": 9,
  "mode": "cash",                 // cash | tournament
  "sb": 50, "bb": 100, "ante": 0, "bbAnte": false,
  "levelHands": 10,               // 토너먼트: N핸드마다 블라인드 상승
  "startStack": 10000,
  "autoRebuy": true,              // 캐시: 봇 자동 리바이
  "buttonSeat": -1,               // -1 = 랜덤
  "actionTimer": 30,              // 초. 멀티는 0(무제한) 불가, 10~120
  "botDelay": 800,                // ms
  "autoNext": true, "nextDelay": 2500,
  "replaceAfterSec": 120,         // 캐시: 끊긴 사람을 봇으로 대체하기까지
  "eliminateAfterSec": 120,       // 토너먼트: 끊긴 사람을 탈락시키기까지
  "seatStacks": null              // 좌석별 시작 칩 [좌석0, 좌석1, …] (null = 모두 startStack). 대기실 좌석 구성으로만 변경
}
```

### 3-4. `room_seats` — 좌석

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `room_id` | TEXT | PK(1), FK → `rooms.id` | |
| `seat_no` | INTEGER | PK(2) | 0부터 `numSeats-1` |
| `kind` | TEXT | NOT NULL, CHECK IN (`open`,`human`,`bot`) | `open` = 비었고 사람이 앉을 수 있음 |
| `user_id` | INTEGER | NULL, FK → `users.id` | `human`이면 착석자. `bot`인데 값이 있으면 그 사람이 봇으로 대체된 상태(복귀 대상) |
| `bot_profile` | TEXT | NULL | `gto`,`nit`,`lag`,`station`,`random` (`js/strategy.js`의 `PROFILES` 키) |
| `stack` | INTEGER | NOT NULL, 기본 0 | 현재 칩 (봇 대체 중이면 봇의 칩) |
| `human_stack` | INTEGER | NULL | 봇으로 대체될 때 사람의 칩. 복귀하면 이 값으로 되돌림 |
| `buy_in_total` | INTEGER | NOT NULL, 기본 0 | 누적 바이인 |
| `rebuys` | INTEGER | NOT NULL, 기본 0 | |
| `away_since` | INTEGER | NULL | 연결이 끊긴 시각 (대체/탈락 타이머 기준) |
| `eliminated_place` | INTEGER | NULL | 토너먼트 탈락 순위 |

인덱스: `idx_seats_user (user_id)`. 재접속할 때 내 좌석을 찾는 용도.

### 3-5. `hands` — 핸드

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | INTEGER | PK | |
| `room_id` | TEXT | NOT NULL, FK → `rooms.id` | |
| `hand_no` | INTEGER | NOT NULL | 방 안에서의 번호. UNIQUE(`room_id`,`hand_no`) |
| `button_seat` | INTEGER | NOT NULL | |
| `sb`, `bb`, `ante` | INTEGER | NOT NULL | 그 핸드의 블라인드 (레벨 반영 후) |
| `board` | TEXT | NOT NULL, 기본 `''` | |
| `result_json` | TEXT | NOT NULL | 엔진 `game.result` 그대로 (팟별 승자, 족보) |
| `started_at`, `ended_at` | INTEGER | NOT NULL | |

인덱스: `idx_hands_room (room_id, ended_at)`.

### 3-6. `hand_players` — 핸드 참가자

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `hand_id` | INTEGER | PK(1), FK → `hands.id` | |
| `seat_no` | INTEGER | PK(2) | |
| `user_id` | INTEGER | NULL, FK → `users.id` | 사람이면 값, 봇이면 NULL |
| `bot_profile` | TEXT | NULL | |
| `pos_label` | TEXT | NOT NULL | `BTN`, `SB`, `BB`, `UTG`, … |
| `hole_cards` | TEXT | NOT NULL | ⚠️ **본인이 조회할 때, 또는 `shown=1`일 때만 API로 내보낸다** |
| `shown` | INTEGER | NOT NULL | 쇼다운에서 공개됐는지 |
| `start_stack`, `end_stack`, `won` | INTEGER | NOT NULL | `net = end_stack - start_stack` |

인덱스: `idx_hp_user (user_id)`. 개인 통계와 핸드 기록 조회용.

### 3-7. `hand_actions` — 액션

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `hand_id` | INTEGER | PK(1), FK → `hands.id` | |
| `seq` | INTEGER | PK(2) | 핸드 안에서의 순서 (0부터) |
| `seat_no` | INTEGER | NOT NULL | |
| `street` | TEXT | NOT NULL, CHECK IN (`preflop`,`flop`,`turn`,`river`) | |
| `type` | TEXT | NOT NULL, CHECK IN (`post`,`fold`,`check`,`call`,`bet`,`raise`) | 엔진의 `rec.type` (올인은 `all_in` 플래그로) |
| `amount` | INTEGER | NOT NULL, 기본 0 | 이번 액션으로 낸 칩 |
| `to_amount` | INTEGER | NULL | 벳/레이즈의 "to" 금액 |
| `all_in` | INTEGER | NOT NULL, 기본 0 | |
| `raises_before` | INTEGER | NOT NULL, 기본 0 | 3벳 같은 통계 계산용 (엔진 `rec.raisesBefore`) |
| `chart_match` | INTEGER | NULL | 연습 모드의 차트 일치 여부 (사람만, 클라이언트가 보고) |
| `auto` | INTEGER | NOT NULL, 기본 0 | 시간 초과나 자리 비움으로 자동 처리됨 |
| `created_at` | INTEGER | NOT NULL | |

### 3-8. `audit_log` — 보안 감사 로그

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | INTEGER | PK | |
| `actor_user_id` | INTEGER | NULL | 행위자 (로그인 실패처럼 알 수 없으면 NULL) |
| `target_user_id` | INTEGER | NULL | 대상 사용자 |
| `event` | TEXT | NOT NULL | 아래 이벤트 목록 |
| `ip` | TEXT | NULL | |
| `detail_json` | TEXT | NULL | 이벤트별 부가 정보. **비밀번호, 토큰은 절대 넣지 않음** |
| `created_at` | INTEGER | NOT NULL | |

인덱스: `idx_audit_time (created_at)`, `idx_audit_target (target_user_id)`.
이벤트 값(코드 상수로 관리, CHECK 없음 → 추가할 때 마이그레이션 불필요):
`signup`, `login_ok`, `login_fail`, `login_locked`, `logout`, `password_change`, `approve`, `reject`, `ban`, `unban`, `temp_password`, `force_logout`, `room_create`, `room_close`, `kick`, `rate_limited`.

## 4. 상태 전이

### 4-1. `users.status`

```
          가입
           │
           ▼
       ┌pending┐
  승인 │       │ 거절
       ▼       ▼
     active  rejected ──(관리자 재승인)──▶ active
      │  ▲
  차단 │  │ 차단 해제
      ▼  │
     banned
```
- `active`만 로그인 후 서비스 이용 가능. 그 밖의 상태로 바뀌면 모든 세션을 폐기(`revoked_at`)하고 WebSocket을 끊는다.
- `role='admin'` 계정은 `active` 외의 상태로 바꿀 수 없다 (서버에서 거부).

### 4-2. `rooms.status`

```
waiting ──게임 시작──▶ playing ◀──재개── paused
   │                    │  └──방장 일시정지/사람 0명──▶ paused
   └──────── 방장 종료, 30분 무인, 관리자 강제 종료 ──────▶ closed
```

### 4-3. `room_seats.kind`

```
open ──사람 착석──▶ human ──끊김 후 replaceAfterSec 경과 / 나가기 (캐시)──▶ bot (user_id 유지)
  ▲                  │                                                      │
  │                  └──토너먼트 탈락──▶ (eliminated_place 기록)              │ 원래 사람 복귀
  └──── 게임 시작 전 자리 떠남 ─────────────────────────────────────────────┘ ──▶ human
게임 시작 시 open → bot (user_id NULL)
```

## 5. 쓰기 시점과 트랜잭션

| 시점 | 쓰는 내용 | 트랜잭션 |
|---|---|---|
| 가입 / 승인 / 차단 등 | `users` + `audit_log` | 1건 |
| 로그인 | `sessions` 추가, `users.failed_logins`/`last_seen_at` + `audit_log` | 1건 |
| 방 생성 | `rooms` + `room_seats` N개 | 1건 |
| **핸드 종료** | `hands` + `hand_players` + `hand_actions` + `room_seats.stack` + `rooms` 체크포인트(`hand_no`, `level`, `button_seat`) | **1건 (원자적)** |
| 좌석 변경 (착석, 대체, 복귀, 탈락) | `room_seats` (+ `audit_log`) | 1건 |

- 진행 중인 핸드는 DB에 쓰지 않는다. 서버가 재시작되면 `rooms`/`room_seats`의 마지막 체크포인트로 복구하므로, 진행 중이던 핸드는 무효가 되고 칩은 핸드 시작 전 상태가 된다.
- 쓰기는 Node 프로세스 하나에서만 일어난다 (방 하나당 엔진 하나, 동시 쓰기 경합 없음).

## 6. 마이그레이션 절차 (스키마 변경 방법)

### 6-1. 구조

```
server/migrations/
  001_init.sql
  002_<설명>.sql      ← 새 변경은 다음 번호로 파일을 추가
```
- 적용 여부는 SQLite의 `PRAGMA user_version`으로 관리한다 (= 마지막으로 적용한 파일 번호).
- 서버가 시작할 때 `user_version`보다 큰 번호의 파일을 순서대로, **파일마다 트랜잭션 하나로** 적용한다.
- 적용 전에 DB 파일을 `holdem.db.bak-<버전>-<시각>`으로 자동 백업한다.
- **이미 배포된 마이그레이션 파일은 절대 수정하지 않는다.** 고칠 게 있으면 새 번호로 추가한다.

### 6-2. 변경 유형별 방법

| 변경 | 방법 | 마이그레이션 |
|---|---|---|
| 방 설정 항목 추가 | `config_json`에 키를 추가하고 서버 기본값 병합(`Object.assign(DEFAULTS, saved)`)에 반영. `v` 증가 | 불필요 |
| 감사 이벤트 추가 | 코드 상수에 추가 | 불필요 |
| 컬럼 추가 | `ALTER TABLE t ADD COLUMN c ... DEFAULT ...` (NOT NULL이면 기본값 필수) | 필요 |
| 인덱스 추가 | `CREATE INDEX IF NOT EXISTS ...` | 필요 |
| 테이블 추가 | `CREATE TABLE ...` | 필요 |
| 컬럼 이름 변경 / 삭제 | `ALTER TABLE t RENAME COLUMN a TO b` / `DROP COLUMN` (인덱스나 FK가 걸린 컬럼은 아래 재생성 방식) | 필요 |
| CHECK 값 추가, 타입 변경, 제약 변경 | **테이블 재생성** (§6-3) | 필요 |

### 6-3. 테이블 재생성 패턴 (SQLite는 제약 조건을 ALTER할 수 없음)

```sql
PRAGMA foreign_keys = OFF;          -- 마이그레이션 실행기가 트랜잭션 바깥에서 설정
BEGIN;
CREATE TABLE users_new ( ... 새 정의 ... );
INSERT INTO users_new (컬럼들) SELECT 컬럼들 FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
CREATE INDEX idx_users_status ON users(status);   -- 인덱스 다시 생성
PRAGMA foreign_key_check;           -- 결과가 비어야 함
COMMIT;
PRAGMA foreign_keys = ON;
```

## 7. 변경 체크리스트

스키마를 바꿀 때마다 아래를 모두 확인한다.

- [ ] `server/migrations/NNN_*.sql` 추가 (기존 파일 수정 금지)
- [ ] 이 문서의 §3 테이블 명세, §2 ERD, §4 상태 전이 갱신
- [ ] §10 변경 이력에 한 줄 추가 (날짜, 마이그레이션 번호, 내용)
- [ ] 서버 코드의 쿼리와 기본값 반영
- [ ] 마이그레이션 테스트: 빈 DB에서 전체 적용, **직전 버전 DB에서** 증분 적용이 모두 성공하는지 (`tests/`)
- [ ] 민감 컬럼(해시, 토큰, 홀카드)을 새로 만들었다면 API 응답에서 걸러지는지 테스트
- [ ] 스테이징 배포 → 스테이징 DB에서 실제 적용 확인 → 운영 배포

## 8. 보관과 백업

| 대상 | 정책 |
|---|---|
| `sessions` | 만료되거나 폐기된 지 30일이 지나면 삭제 (하루 1회 정리) |
| `audit_log` | 1년 보관 후 삭제 |
| `rooms`(closed), `hands` 계열 | 영구 보관 (개인 통계 원천). 용량 문제가 생기면 그때 정책 결정 |
| 백업 | 매일 `sqlite3 holdem.db ".backup /var/backups/holdem/holdem-YYYYMMDD.db"`, 최근 7개 보관. 마이그레이션 직전 자동 백업은 별도 |

## 9. 향후 확장 후보

필요해질 때 마이그레이션으로 추가한다. 지금은 만들지 않는다.

- `user_stats` 집계 테이블: 핸드가 많아져 통계 계산이 느려지면, 핸드 종료 트랜잭션에서 누적 갱신
- `user_settings`: 화면 설정을 기기 간에 동기화하고 싶을 때 (지금은 localStorage)
- 관리자 2단계 인증: `totp_secret` 컬럼은 이미 예약됨. 복구 코드 테이블 추가
- 채팅: `room_messages(room_id, user_id, body, created_at)`, 길이 제한과 XSS 처리 필수
- 다른 DB로 이전 (PostgreSQL 등): 시각은 정수 ms, 열거형은 TEXT, JSON은 TEXT로 두어 이전하기 쉽게 설계함

## 10. 변경 이력

| 날짜 | 마이그레이션 | 내용 |
|---|---|---|
| 2026-12-07 | (설계) | 초안: users, sessions, rooms, room_seats, hands, hand_players, hand_actions, audit_log |
| 2026-12-07 | 001 | 초기 스키마 구현. 방 설정 JSON에 `seatStacks`(좌석별 시작 칩) 추가 — 마이그레이션 불필요 (§6-2) |
