-- 001: 초기 스키마 (docs/DB_SCHEMA.md §3 과 일치해야 함)

CREATE TABLE users (
  id                   INTEGER PRIMARY KEY,
  login_id             TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  nickname             TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash        TEXT    NOT NULL,
  role                 TEXT    NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  status               TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'rejected', 'banned')),
  must_change_password INTEGER NOT NULL DEFAULT 0,
  totp_secret          TEXT,
  failed_logins        INTEGER NOT NULL DEFAULT 0,
  locked_until         INTEGER,
  signup_ip            TEXT,
  approved_by          INTEGER REFERENCES users(id),
  approved_at          INTEGER,
  created_at           INTEGER NOT NULL,
  last_seen_at         INTEGER
);
CREATE INDEX idx_users_status ON users(status);

CREATE TABLE sessions (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  token_hash   TEXT    NOT NULL UNIQUE,
  csrf_token   TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at   INTEGER,
  user_agent   TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE rooms (
  id           TEXT    PRIMARY KEY,
  host_user_id INTEGER NOT NULL REFERENCES users(id),
  name         TEXT    NOT NULL,
  status       TEXT    NOT NULL CHECK (status IN ('waiting', 'playing', 'paused', 'closed')),
  locked       INTEGER NOT NULL DEFAULT 0,
  config_json  TEXT    NOT NULL,
  level        INTEGER NOT NULL DEFAULT 0,
  button_seat  INTEGER NOT NULL DEFAULT -1,
  hand_no      INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  closed_at    INTEGER
);
CREATE INDEX idx_rooms_status ON rooms(status);

CREATE TABLE room_seats (
  room_id          TEXT    NOT NULL REFERENCES rooms(id),
  seat_no          INTEGER NOT NULL,
  kind             TEXT    NOT NULL CHECK (kind IN ('open', 'human', 'bot')),
  user_id          INTEGER REFERENCES users(id),
  bot_profile      TEXT,
  stack            INTEGER NOT NULL DEFAULT 0,
  human_stack      INTEGER,
  buy_in_total     INTEGER NOT NULL DEFAULT 0,
  rebuys           INTEGER NOT NULL DEFAULT 0,
  away_since       INTEGER,
  eliminated_place INTEGER,
  PRIMARY KEY (room_id, seat_no)
);
CREATE INDEX idx_seats_user ON room_seats(user_id);

CREATE TABLE hands (
  id          INTEGER PRIMARY KEY,
  room_id     TEXT    NOT NULL REFERENCES rooms(id),
  hand_no     INTEGER NOT NULL,
  button_seat INTEGER NOT NULL,
  sb          INTEGER NOT NULL,
  bb          INTEGER NOT NULL,
  ante        INTEGER NOT NULL,
  board       TEXT    NOT NULL DEFAULT '',
  result_json TEXT    NOT NULL,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER NOT NULL,
  UNIQUE (room_id, hand_no)
);
CREATE INDEX idx_hands_room ON hands(room_id, ended_at);

CREATE TABLE hand_players (
  hand_id     INTEGER NOT NULL REFERENCES hands(id),
  seat_no     INTEGER NOT NULL,
  user_id     INTEGER REFERENCES users(id),
  bot_profile TEXT,
  pos_label   TEXT    NOT NULL,
  hole_cards  TEXT    NOT NULL,
  shown       INTEGER NOT NULL,
  start_stack INTEGER NOT NULL,
  end_stack   INTEGER NOT NULL,
  won         INTEGER NOT NULL,
  PRIMARY KEY (hand_id, seat_no)
);
CREATE INDEX idx_hp_user ON hand_players(user_id);

CREATE TABLE hand_actions (
  hand_id       INTEGER NOT NULL REFERENCES hands(id),
  seq           INTEGER NOT NULL,
  seat_no       INTEGER NOT NULL,
  street        TEXT    NOT NULL CHECK (street IN ('preflop', 'flop', 'turn', 'river')),
  type          TEXT    NOT NULL CHECK (type IN ('post', 'fold', 'check', 'call', 'bet', 'raise')),
  amount        INTEGER NOT NULL DEFAULT 0,
  to_amount     INTEGER,
  all_in        INTEGER NOT NULL DEFAULT 0,
  raises_before INTEGER NOT NULL DEFAULT 0,
  chart_match   INTEGER,
  auto          INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (hand_id, seq)
);

CREATE TABLE audit_log (
  id             INTEGER PRIMARY KEY,
  actor_user_id  INTEGER,
  target_user_id INTEGER,
  event          TEXT    NOT NULL,
  ip             TEXT,
  detail_json    TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX idx_audit_time ON audit_log(created_at);
CREATE INDEX idx_audit_target ON audit_log(target_user_id);
