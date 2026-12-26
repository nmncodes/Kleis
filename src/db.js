import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import { dirname } from 'path';

/** @param {string} dbPath */
export function initDB(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 3000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS transfers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      room_code   TEXT    NOT NULL,
      file_name   TEXT    NOT NULL,
      file_size   INTEGER NOT NULL,
      chunks_sent INTEGER DEFAULT 0,
      duration_ms INTEGER DEFAULT 0,
      speed_bps   REAL    DEFAULT 0,
      status      TEXT    NOT NULL DEFAULT 'started',   -- started | completed | failed
      sender_ip   TEXT,
      receiver_ip TEXT,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_transfers_created ON transfers(created_at);
    CREATE INDEX IF NOT EXISTS idx_transfers_status  ON transfers(status);
  `);

  return db;
}
