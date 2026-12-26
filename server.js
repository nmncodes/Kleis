import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import rateLimit from 'express-rate-limit';
import { initDB } from './src/db.js';
import { createSignaling } from './src/signaling.js';
import { createStatsRouter } from './src/stats.js';
import { RoomManager } from './src/rooms.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PORT = parseInt(process.env.PORT || '3000', 10);
const ROOM_TTL = parseInt(process.env.ROOM_TTL_MS || '600000', 10);

// ── Express ────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

// Rate limiter — applies to API routes
const limiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10),
  max: parseInt(process.env.RATE_LIMIT_MAX || '100', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, slow down' },
});
app.use('/api', limiter);

// Serve static frontend
app.use(express.static(join(__dirname, 'public')));

// ── Database ───────────────────────────────────────────────────────
const db = initDB(join(__dirname, 'data', 'deskdrop.db'));

// ── Room manager ───────────────────────────────────────────────────
const rooms = new RoomManager({
  ttlMs: ROOM_TTL,
  maxPerIp: parseInt(process.env.MAX_ROOMS_PER_IP || '10', 10),
});

// ── Stats API ──────────────────────────────────────────────────────
app.use('/api', createStatsRouter(db, rooms));

// SPA fallback
app.get('*', (_req, res) => {
  res.sendFile(join(__dirname, 'public', 'index.html'));
});

// ── HTTP + WebSocket ───────────────────────────────────────────────
const server = createServer(app);
createSignaling(server, rooms, db);

server.listen(PORT, () => {
  console.log(`\n  DeskDrop running → http://localhost:${PORT}\n`);
});
