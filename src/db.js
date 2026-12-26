import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';

export function initDb(path = 'data/Synapse.db') {
  mkdirSync('data', { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS transfers (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      room_code    TEXT    NOT NULL,
      file_name    TEXT    NOT NULL,
      file_size    INTEGER NOT NULL DEFAULT 0,
      file_count   INTEGER NOT NULL DEFAULT 1,
      total_bytes  INTEGER NOT NULL DEFAULT 0,
      sender_ip    TEXT,
      receiver_ip  TEXT,
      status       TEXT    NOT NULL DEFAULT 'started',
      chunks_sent  INTEGER DEFAULT 0,
      duration_ms  INTEGER DEFAULT 0,
      speed_bps    INTEGER DEFAULT 0,
      started_at   DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  return db;
}
