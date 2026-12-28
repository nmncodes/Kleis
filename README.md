# Kleis

Browser-to-browser file transfer via WebRTC. No server storage, no sign-up.

## How it works

1. **Sender** drops files on the page, or creates a room first → gets a 6-character code, link and QR code
2. **Receiver** opens the link → sees the file names and sizes → accepts or declines
3. Files transfer peer-to-peer through parallel `RTCDataChannel`s — the server never touches the file

The signaling server only relays the ~2 KB WebRTC handshake (SDP offers + ICE candidates). File data flows directly between browsers, or through a TURN relay (still encrypted) if you configure one and the networks block direct connections.

## Features

- Pause, resume and cancel from either side; automatic recovery from dropped connections
- Accept / decline, with files saved as downloads or straight into a folder
- Folders keep their structure (as a `.zip`, or real folders with "Save to folder"); more than 10 files also arrive as a `.zip`
- Retries a failed first connection, and keeps the screen on while a transfer runs
- Several receivers per room, including late joiners
- Current speed, time left, and whether the connection is direct or relayed
- A cat to watch, or play with, during a transfer; and a question before anyone leaves one by accident
- Drag and drop, optional room password, installable as an app

"Save to folder" needs the File System Access API (Chrome and Edge on a computer).

## Architecture

```
┌──────────┐    WebSocket (SDP/ICE)    ┌──────────────┐    WebSocket    ┌──────────┐
│  Sender  │ ────────────────────────► │  Signaling   │ ◄───────────── │ Receiver │
│ (browser)│                           │  Server      │                │ (browser)│
└────┬─────┘                           └──────────────┘                └────┬─────┘
     │                                                                      │
     │              RTCDataChannel (direct, encrypted)                      │
     └──────────────────────────────────────────────────────────────────────┘
```

## Stack

- **Server**: Node.js, Express, `ws` (WebSocket), `better-sqlite3` (transfer logging)
- **Client**: Vanilla JS (ES modules), raw WebRTC (no PeerJS)
- **NAT traversal**: Google STUN servers, plus an optional TURN relay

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

## Key design decisions

- **Raw WebRTC over PeerJS** — full control over ICE, SDP, and data channel config
- **Parallel connections** — each transfer is spread over 8 peer connections (4 per receiver in shared rooms) with independent congestion control, so packet loss doesn't stall the whole transfer
- **Back-pressure** — each connection is refilled as its buffer drains, and the sender never gets more than 64 MB ahead of what the receiver has stored
- **Pause / resume** — either side can pause; the send queue is kept to about half a second of data so it takes effect quickly
- **Resumable transfers** — if the connection drops, both sides reconnect automatically (for up to 5 min, with both tabs left open) and only the missing data is sent
- **Room TTL** — rooms auto-expire after 10 min of inactivity (active transfers keep theirs alive); reaper runs every 30s
- **Per-IP rate limiting** — max 50 rooms per IP, 100 API requests per 15 min
- **Transfer logging** — every transfer logged to SQLite with file size, duration, speed, status — never file names or IP addresses
