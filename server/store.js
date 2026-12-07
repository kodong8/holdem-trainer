'use strict';
/* 방·좌석·핸드 저장소 (DB: rooms, room_seats, hands, hand_players, hand_actions)
 * 핸드가 끝날 때 saveHand() 한 번의 트랜잭션으로 핸드 기록 + 좌석 칩 + 방 체크포인트를 함께 쓴다.
 */
const { tx } = require('./db');

class Store {
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
    const q = (sql) => db.prepare(sql);
    this.q = {
      insertRoom: q(`INSERT INTO rooms (id, host_user_id, name, status, locked, config_json, level, button_seat, hand_no, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      updateRoom: q(`UPDATE rooms SET name = ?, status = ?, locked = ?, config_json = ?, level = ?, button_seat = ?, hand_no = ?, closed_at = ?
                     WHERE id = ?`),
      upsertSeat: q(`INSERT INTO room_seats (room_id, seat_no, kind, user_id, bot_profile, stack, human_stack, buy_in_total, rebuys, away_since, eliminated_place)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (room_id, seat_no) DO UPDATE SET kind = excluded.kind, user_id = excluded.user_id, bot_profile = excluded.bot_profile,
                       stack = excluded.stack, human_stack = excluded.human_stack, buy_in_total = excluded.buy_in_total, rebuys = excluded.rebuys,
                       away_since = excluded.away_since, eliminated_place = excluded.eliminated_place`),
      deleteSeatsFrom: q('DELETE FROM room_seats WHERE room_id = ? AND seat_no >= ?'),
      insertHand: q(`INSERT INTO hands (room_id, hand_no, button_seat, sb, bb, ante, board, result_json, started_at, ended_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      insertHandPlayer: q(`INSERT INTO hand_players (hand_id, seat_no, user_id, bot_profile, pos_label, hole_cards, shown, start_stack, end_stack, won)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      insertAction: q(`INSERT INTO hand_actions (hand_id, seq, seat_no, street, type, amount, to_amount, all_in, raises_before, chart_match, auto, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      activeRooms: q("SELECT * FROM rooms WHERE status != 'closed' ORDER BY created_at"),
      seatsOf: q('SELECT * FROM room_seats WHERE room_id = ? ORDER BY seat_no'),
      nickname: q('SELECT nickname FROM users WHERE id = ?'),
      // 내 누적 통계 (사람이 직접 플레이한 핸드만: 봇이 대신한 핸드는 user_id NULL)
      userStats: q(`SELECT COUNT(*) AS hands,
                      COALESCE(SUM(CAST(hp.end_stack - hp.start_stack AS REAL) / h.bb), 0) AS netBB,
                      COALESCE(SUM(EXISTS (SELECT 1 FROM hand_actions a WHERE a.hand_id = hp.hand_id AND a.seat_no = hp.seat_no
                                    AND a.street = 'preflop' AND a.type IN ('call', 'bet', 'raise'))), 0) AS vpip,
                      COALESCE(SUM(EXISTS (SELECT 1 FROM hand_actions a WHERE a.hand_id = hp.hand_id AND a.seat_no = hp.seat_no
                                    AND a.street = 'preflop' AND a.type IN ('bet', 'raise'))), 0) AS pfr
                    FROM hand_players hp JOIN hands h ON h.id = hp.hand_id
                    WHERE hp.user_id = ?`),
      userChart: q(`SELECT COUNT(*) AS total, COALESCE(SUM(a.chart_match), 0) AS matched
                    FROM hand_actions a JOIN hand_players hp ON hp.hand_id = a.hand_id AND hp.seat_no = a.seat_no
                    WHERE hp.user_id = ? AND a.chart_match IS NOT NULL`),
    };
  }

  roomArgs(r) {
    return [r.name, r.status, r.locked ? 1 : 0, JSON.stringify(r.config), r.level | 0, r.buttonSeat ?? -1, r.handNo | 0, r.closedAt ?? null, r.id];
  }
  seatArgs(roomId, s) {
    return [roomId, s.seatNo, s.kind, s.userId ?? null, s.botProfile ?? null, s.stack | 0, s.humanStack ?? null,
      s.buyInTotal | 0, s.rebuys | 0, s.awaySince ?? null, s.eliminatedPlace ?? null];
  }

  createRoom(r) {
    tx(this.db, () => {
      this.q.insertRoom.run(r.id, r.hostUserId, r.name, r.status, r.locked ? 1 : 0, JSON.stringify(r.config), r.level | 0, r.buttonSeat ?? -1, r.handNo | 0, r.createdAt);
      for (const s of r.seats) this.q.upsertSeat.run(...this.seatArgs(r.id, s));
    });
  }

  saveRoom(r) { this.q.updateRoom.run(...this.roomArgs(r)); }

  saveSeats(r) {
    tx(this.db, () => {
      for (const s of r.seats) this.q.upsertSeat.run(...this.seatArgs(r.id, s));
      this.q.deleteSeatsFrom.run(r.id, r.seats.length);
    });
  }

  userStats(userId) {
    const a = this.q.userStats.get(userId), c = this.q.userChart.get(userId);
    return { hands: Number(a.hands), netBB: Math.round(Number(a.netBB) * 10) / 10, vpip: Number(a.vpip), pfr: Number(a.pfr),
      chartMatch: Number(c.matched), chartTotal: Number(c.total) };
  }

  saveRoomAndSeats(r) { tx(this.db, () => { this.saveRoom(r); this.saveSeats(r); }); }

  /* hand = { handNo, buttonSeat, sb, bb, ante, board, result, startedAt, endedAt,
   *          players: [{ seatNo, userId, botProfile, posLabel, holeCards, shown, startStack, endStack, won }],
   *          actions: [{ seq, seatNo, street, type, amount, to, allIn, raisesBefore, chartMatch, auto, at }] } */
  saveHand(r, hand) {
    return tx(this.db, () => {
      const res = this.q.insertHand.run(r.id, hand.handNo, hand.buttonSeat, hand.sb, hand.bb, hand.ante, hand.board,
        JSON.stringify(hand.result), hand.startedAt, hand.endedAt);
      const hid = Number(res.lastInsertRowid);
      for (const p of hand.players) {
        this.q.insertHandPlayer.run(hid, p.seatNo, p.userId ?? null, p.botProfile ?? null, p.posLabel, p.holeCards, p.shown ? 1 : 0, p.startStack, p.endStack, p.won);
      }
      for (const a of hand.actions) {
        this.q.insertAction.run(hid, a.seq, a.seatNo, a.street, a.type, a.amount | 0, a.to ?? null, a.allIn ? 1 : 0, a.raisesBefore | 0,
          a.chartMatch == null ? null : (a.chartMatch ? 1 : 0), a.auto ? 1 : 0, a.at);
      }
      this.saveRoom(r);
      this.saveSeats(r);
      return hid;
    });
  }

  loadActiveRooms() {
    return this.q.activeRooms.all().map((row) => ({
      id: row.id, hostUserId: row.host_user_id, name: row.name, status: row.status, locked: !!row.locked,
      config: JSON.parse(row.config_json), level: row.level, buttonSeat: row.button_seat, handNo: row.hand_no,
      createdAt: row.created_at, closedAt: row.closed_at,
      seats: this.q.seatsOf.all(row.id).map((s) => ({
        seatNo: s.seat_no, kind: s.kind, userId: s.user_id, botProfile: s.bot_profile, stack: s.stack, humanStack: s.human_stack,
        buyInTotal: s.buy_in_total, rebuys: s.rebuys, awaySince: s.away_since, eliminatedPlace: s.eliminated_place,
      })),
    }));
  }

  nicknameOf(userId) { const r = this.q.nickname.get(userId); return r ? r.nickname : null; }
}

module.exports = { Store };
