import { Router } from 'express';

/* ── Public stats ─────────────────────────────────────────── */
export function statsRouter(db, rooms) {
  const router = Router();

  router.get('/stats', (_req, res) => {
    const row = db.prepare(`
      SELECT
        COUNT(*)                                              AS total_transfers,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status = 'failed'    THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'started'   THEN 1 ELSE 0 END) AS in_progress,
        COALESCE(SUM(CASE WHEN status = 'completed' THEN total_bytes END), 0) AS total_bytes
      FROM transfers
    `).get();
    res.json({ ...row, rooms: rooms.snapshot() });
  });

  return router;
}

/* ── Admin routes (key-protected) ─────────────────────────── */
export function adminRouter(db, rooms) {
  const router = Router();
  const ADMIN_KEY = process.env.ADMIN_KEY || '';

  // Simple key check middleware
  router.use((req, res, next) => {
    const key = req.headers['x-admin-key'] || req.query.key;
    if (!ADMIN_KEY) return res.status(503).json({ error: 'Admin not configured — set ADMIN_KEY in .env' });
    if (key !== ADMIN_KEY) return res.status(401).json({ error: 'Invalid admin key' });
    next();
  });

  // Overview
  router.get('/overview', (_req, res) => {
    const stats = db.prepare(`
      SELECT
        COUNT(*)                                              AS total_transfers,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status = 'failed'    THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'started'   THEN 1 ELSE 0 END) AS in_progress,
        COALESCE(SUM(CASE WHEN status = 'completed' THEN total_bytes END), 0) AS total_bytes_transferred
      FROM transfers
    `).get();
    res.json({ ...stats, rooms: rooms.snapshot() });
  });

  // Recent transfers
  router.get('/transfers', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Number(req.query.offset) || 0;
    const rows = db.prepare(`
      SELECT id, room_code, file_name, file_size, file_count, total_bytes,
             sender_ip, receiver_ip, status, chunks_sent, duration_ms, speed_bps,
             started_at
      FROM transfers ORDER BY id DESC LIMIT ? OFFSET ?
    `).all(limit, offset);
    res.json(rows);
  });

  // Active rooms
  router.get('/rooms', (_req, res) => {
    const list = [];
    for (const [code, room] of rooms.rooms) {
      list.push({
        code,
        hasPassword: !!room.passwordHash,
        hasSender: !!room.sender,
        hasReceiver: !!room.receiver,
        resuming: room.resuming,
        createdAt: room.createdAt,
        lastActivity: room.lastActivity,
      });
    }
    res.json(list);
  });

  // Kill a room
  router.delete('/rooms/:code', (req, res) => {
    const code = req.params.code.toUpperCase();
    const room = rooms.get(code);
    if (!room) return res.status(404).json({ error: 'Room not found' });

    for (const ws of [room.sender, room.receiver]) {
      if (ws?.readyState === 1) {
        ws.send(JSON.stringify({ type: 'error', message: 'Room closed by admin' }));
        ws.close(4002, 'Admin close');
      }
    }
    rooms.destroy(code);
    res.json({ ok: true });
  });

  return router;
}
