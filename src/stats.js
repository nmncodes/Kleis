import { Router } from 'express';

/**
 * REST API for transfer stats and room info.
 *
 * GET /api/stats          → aggregate numbers
 * GET /api/transfers      → recent transfer log (last 50)
 * GET /api/rooms          → current room snapshot
 */
export function createStatsRouter(db, rooms) {
  const router = Router();

  const countAll       = db.prepare(`SELECT COUNT(*) AS n FROM transfers`);
  const countCompleted = db.prepare(`SELECT COUNT(*) AS n FROM transfers WHERE status = 'completed'`);
  const countFailed    = db.prepare(`SELECT COUNT(*) AS n FROM transfers WHERE status = 'failed'`);
  const totalBytes     = db.prepare(`SELECT COALESCE(SUM(file_size), 0) AS b FROM transfers WHERE status = 'completed'`);
  const avgSpeed       = db.prepare(`SELECT COALESCE(AVG(speed_bps), 0) AS s FROM transfers WHERE status = 'completed' AND speed_bps > 0`);
  const recentList     = db.prepare(`SELECT id, room_code, file_name, file_size, chunks_sent, duration_ms, speed_bps, status, created_at FROM transfers ORDER BY id DESC LIMIT 50`);

  // ── Aggregate stats ──────────────────────────────────────────
  router.get('/stats', (_req, res) => {
    const roomSnap = rooms.snapshot();
    res.json({
      rooms: roomSnap,
      transfers: {
        total:        countAll.get().n,
        completed:    countCompleted.get().n,
        failed:       countFailed.get().n,
        totalBytes:   totalBytes.get().b,
        avgSpeedBps:  Math.round(avgSpeed.get().s),
      },
    });
  });

  // ── Recent transfers ─────────────────────────────────────────
  router.get('/transfers', (_req, res) => {
    res.json(recentList.all());
  });

  // ── Room snapshot ────────────────────────────────────────────
  router.get('/rooms', (_req, res) => {
    res.json(rooms.snapshot());
  });

  return router;
}
