# Kleis

[![tests](https://github.com/nmncodes/Kleis/actions/workflows/test.yml/badge.svg)](https://github.com/nmncodes/Kleis/actions/workflows/test.yml)

**Send large files straight from one browser to another.** No upload to a server, no sign-up, no app.

**Try it: [kleis.onrender.com](https://kleis.onrender.com)** (free hosting, so the first visit can take a minute to wake up)

<p>
  <img src="docs/sending.png" height="420" alt="Sending three files: progress, speed, time left, and a pixel cat jumping over yarn">
  <img src="docs/accept.png" height="420" alt="The receiver on a phone, asked to accept or decline the files">
</p>

## How it works

1. The **sender** drops files on the page and gets a 6-character code, a link and a QR code.
2. The **receiver** opens the link, sees the file names and sizes, and accepts or declines.
3. The files go from browser to browser over WebRTC.

```mermaid
flowchart LR
  S[Sender's browser] <-->|handshake, WebSocket| K[Kleis server]
  K <-->|handshake, WebSocket| R[Receiver's browser]
  S ==>|files, direct and encrypted| R
  S -.->|only if direct is blocked| T[TURN relay]
  T -.-> R
```

The Kleis server only introduces the two browsers to each other. It never receives the files.

## Features

- Pause, resume or cancel from either side
- Recovers from dropped connections and sends only what's missing
- Works across networks that block direct connections, through an encrypted relay
- Several receivers per room, optional password, folders, drag and drop
- Saves to downloads, a `.zip`, or straight into a folder (Chrome and Edge on a computer)
- Shows speed, time left, and whether the connection is direct or relayed
- Keeps the screen on, and asks before anyone leaves a transfer by accident
- A cat that naps while you wait, and jumps over yarn if you tap it

## The interesting problems

**One lost packet slows everything down.** A single connection cuts its speed whenever a packet goes missing. Kleis spreads each transfer over 8 peer connections (4 per receiver in group rooms), each with its own congestion control, so a loss slows only one of them. On a simulated link with 100 ms round trip and 0.5% packet loss, an 8 MB file went from 178 to 804 KB/s, about 4.5x.

**Connections drop, and WebRTC won't continue a transfer.** Every chunk says which file and position it belongs to, so chunks can arrive in any order. After a drop both browsers reconnect by themselves, the receiver lists the byte ranges it already has, and the sender skips those.

**A fast sender can flood a slow receiver.** The receiver confirms what it has *stored*, not just received, and the sender never gets more than 64 MB ahead. Each connection queues only about half a second of data, so Pause takes effect quickly.

**Some networks block direct connections.** When both sides are behind strict NATs, traffic goes through a TURN relay. The server creates short-lived relay credentials, so the real key never reaches a browser.

**Browsers lose downloads without saying so.** Chrome silently drops downloads after the tenth one started at once. Longer lists arrive as one `.zip`, and the final screen lets the receiver save each download again.

## Security

- WebRTC encrypts every connection (DTLS). On top of that, chunks are encrypted with AES-256-GCM using a new key per transfer, sent directly between the browsers. The relay can't read the files.
- The server is trusted to introduce the right two browsers. A malicious server could put itself in between, as there is no code to compare on both sides yet.
- Transfers are logged with size, duration, speed and status, but never with file names or IP addresses.

## Limits

- Both pages have to stay open. Nothing is stored for later.
- Rooms live in the server's memory, so a restart ends them.
- Tested in Chrome. Safari and Firefox haven't been tested properly yet.

## Stack

- **Server:** Node.js, Express, `ws`, `better-sqlite3`
- **Browser:** plain JavaScript modules and the raw WebRTC API, with no framework, build step or PeerJS
- **Hosting:** Render, with Cloudflare TURN as the relay

## Setup

```bash
npm install
cp .env.example .env    # optional — defaults work fine
npm start               # → http://localhost:3000
```

### Relay (TURN)

Without a relay, two people whose networks both block direct connections can't connect. Set one of:

- **Cloudflare TURN**: `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN`. The server creates short-lived credentials.
- **Any TURN server**: `TURN_URLS` (comma-separated), `TURN_USERNAME` and `TURN_CREDENTIAL`.

Relayed traffic counts against the relay's quota. Browsers only use it when a direct connection fails.

### Search engines

`/robots.txt`, `/sitemap.xml` and link previews use the public address, which Render provides
automatically. With your own domain, set `SITE_URL`. To verify the site in Google Search
Console, set `GOOGLE_SITE_VERIFICATION` to the `content` value of its HTML tag.

## Tests

```bash
npm test                # everything
npm run test:unit       # transfer protocol and server, about 2 seconds
npm run test:browser    # real transfers in Chrome, about 30 seconds
```

The browser tests open two isolated Chrome windows and send real files between them. They cover lost connections, a failed first attempt, plain `http` addresses and leaving halfway. They need Chrome installed (set `CHROME_PATH` if it isn't found) but no extra packages. GitHub runs all tests on every push.

## Project structure

```
├── server.js            # Express + WebSocket entry
├── src/
│   ├── signaling.js     # WebSocket signaling protocol
│   ├── rooms.js         # Room manager (TTL, seats, per-IP limits)
│   ├── ice.js           # STUN / TURN servers for the browsers
│   ├── db.js            # SQLite schema + init
│   └── stats.js         # /api/stats and /api/admin/*
├── public/
│   ├── index.html       # Single page
│   ├── css/style.css    # Dark theme UI
│   └── js/
│       ├── app.js       # Main orchestrator: rooms, signaling, views
│       ├── outbound.js  # Sending to one receiver
│       ├── inbound.js   # Receiving
│       ├── transfer-state.js # Shared by both: progress, pause, reconnecting
│       ├── peer-session.js   # A set of WebRTC connections to one peer
│       ├── rtc.js       # Raw WebRTC connection
│       ├── transfer.js  # Chunked file send/receive protocol
│       ├── storage.js   # Saving received files: disk, folder, download
│       ├── zip.js       # Streaming .zip writer
│       ├── drop.js      # Drag and drop
│       ├── meter.js     # Speed and time left
│       ├── wake.js      # Keeps the screen on
│       ├── cat.js       # The napping cat and its game
│       ├── ui.js        # DOM helpers + formatters
│       └── qr.js        # QR code for room URL
├── test/
│   ├── unit/            # Transfer protocol, server, zip
│   └── browser/         # Real transfers in real Chrome
├── data/                # SQLite DB (auto-created)
├── .env.example
└── package.json
```

## API

| Endpoint | Description |
|---|---|
| `GET /health` | Health check for uptime monitors: 200 `{"status":"ok"}`, or 503 if the database is down |
| `GET /api/stats` | Aggregate stats (rooms, transfers, bytes, avg speed) |
| `GET /api/ice` | STUN / TURN servers for the browser |
| `GET /api/admin/*` | Overview, transfers and rooms; needs `ADMIN_KEY` |

Rooms close after 10 minutes without activity. Each visitor can have 50 open rooms and make 100 API requests per minute.
