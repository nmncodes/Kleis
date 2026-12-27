import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import rateLimit from 'express-rate-limit';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import { initDb } from './src/db.js';
import { RoomManager } from './src/rooms.js';
import { createSignaling } from './src/signaling.js';
import { createIceServers } from './src/ice.js';
import { statsRouter, adminRouter } from './src/stats.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;

/** Public address used in search and link-preview tags. Render sets RENDER_EXTERNAL_URL itself. */
const SITE_URL = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`)
  .replace(/\/+$/, '');

const app = express();
const server = createServer(app);

/* ── Database ─────────────────────────────────────────────── */
const db = initDb();

/* ── Room manager ─────────────────────────────────────────── */
const rooms = new RoomManager({
  ttlMs:         Number(process.env.ROOM_TTL_MS)        || 600_000,
  maxPerIp:      Number(process.env.MAX_ROOMS_PER_IP)   || 50, // a whole campus or office can share one IP
  maxReceivers:  Number(process.env.MAX_RECEIVERS)      || 8,
  resumeGraceMs: Number(process.env.RESUME_GRACE_MS)    || 300_000,
});

/* ── Health check (for uptime monitors; not rate limited) ─── */
app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    db.prepare('SELECT 1').get();
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('[health]', err);
    res.status(503).json({ status: 'error' });
  }
});

/* ── Rate limiter ─────────────────────────────────────────── */
app.use('/api', rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
  max:      Number(process.env.RATE_LIMIT_MAX)        || 100,
  standardHeaders: true,
  legacyHeaders:   false,
  // On Render, traffic arrives via Cloudflare, which sets the real visitor IP here
  keyGenerator: (req) => (process.env.RENDER && req.get('cf-connecting-ip')) || req.ip,
}));

/* ── Home page and search engine files ────────────────────── */
app.get('/', async (_req, res, next) => {
  try {
    const token = (process.env.GOOGLE_SITE_VERIFICATION || '').replace(/[^\w-]/g, '');
    const html = await readFile(join(__dirname, 'public', 'index.html'), 'utf8');
    res.type('html').send(html
      .replaceAll('{{SITE_URL}}', SITE_URL)
      .replace('<!-- {{GOOGLE_VERIFICATION}} -->',
        token ? `<meta name="google-site-verification" content="${token}">` : ''));
  } catch (err) { next(err); }
});
app.get('/index.html', (_req, res) => res.redirect(301, '/'));

app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send(`User-agent: *\nDisallow: /api/\n\nSitemap: ${SITE_URL}/sitemap.xml\n`);
});

app.get('/sitemap.xml', (_req, res) => {
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE_URL}/</loc></url>
</urlset>
`);
});

/* ── Static files ─────────────────────────────────────────── */
app.use(express.static(join(__dirname, 'public')));

/* ── Admin page ───────────────────────────────────────────── */
app.get('/admin', (_req, res) => {
  res.sendFile(join(__dirname, 'public', 'admin.html'));
});

/* ── API routes ───────────────────────────────────────────── */
const iceServers = createIceServers();
app.get('/api/ice', async (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ iceServers: await iceServers() });
});
app.use('/api', statsRouter(db, rooms));
app.use('/api/admin', adminRouter(db, rooms));

/* ── WebSocket signaling ──────────────────────────────────── */
createSignaling(server, rooms, db);

/* ── Start ────────────────────────────────────────────────── */
server.listen(PORT, () => {
  console.log(`Fileslinger running on http://localhost:${PORT}`);
});
