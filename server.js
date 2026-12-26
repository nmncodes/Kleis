import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import rateLimit from 'express-rate-limit';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import { initDb } from './src/db.js';
import { RoomManager } from './src/rooms.js';
import { createSignaling } from './src/signaling.js';
import { statsRouter, adminRouter } from './src/stats.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = express();

// Behind a hosting proxy (e.g. Render): use the forwarded client IP for rate limiting
if (process.env.RENDER) app.set('trust proxy', 1);

const server = createServer(app);

/* ── Database ─────────────────────────────────────────────── */
const db = initDb();

/* ── Room manager ─────────────────────────────────────────── */
const rooms = new RoomManager({
  ttlMs:         Number(process.env.ROOM_TTL_MS)        || 600_000,
  maxPerIp:      Number(process.env.MAX_ROOMS_PER_IP)   || 10,
  resumeGraceMs: Number(process.env.RESUME_GRACE_MS)    || 60_000,
});

/* ── Rate limiter ─────────────────────────────────────────── */
app.use('/api', rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
  max:      Number(process.env.RATE_LIMIT_MAX)        || 100,
  standardHeaders: true,
  legacyHeaders:   false,
}));

/* ── Static files ─────────────────────────────────────────── */
app.use(express.static(join(__dirname, 'public')));

/* ── Admin page ───────────────────────────────────────────── */
app.get('/admin', (_req, res) => {
  res.sendFile(join(__dirname, 'public', 'admin.html'));
});

/* ── API routes ───────────────────────────────────────────── */
app.use('/api', statsRouter(db, rooms));
app.use('/api/admin', adminRouter(db, rooms));

/* ── WebSocket signaling ──────────────────────────────────── */
createSignaling(server, rooms, db);

/* ── Start ────────────────────────────────────────────────── */
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Synapse running on http://localhost:${PORT}`);
});
