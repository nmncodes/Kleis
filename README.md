# Synapse

Browser-to-browser file transfer via WebRTC. No server storage, no sign-up.

## How it works

1. **Sender** opens the app and creates a room → gets a 6-digit code
2. **Receiver** enters the code → connects directly via WebRTC
3. Files transfer peer-to-peer through parallel `RTCDataChannel`s — the server never touches the file

The signaling server only relays the ~2 KB WebRTC handshake (SDP offers + ICE candidates). All file data flows directly between browsers.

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
- **NAT traversal**: Google STUN servers

## Setup

```bash
npm install
cp .env.example .env    # optional — defaults work fine
npm start               # → http://localhost:3000
```

## Project structure

```
├── server.js            # Express + WebSocket entry
├── src/
│   ├── signaling.js     # WebSocket signaling protocol
│   ├── rooms.js         # Room manager (TTL, per-IP limits)
│   ├── db.js            # SQLite schema + init
│   └── stats.js         # /api/stats, /api/transfers, /api/rooms
├── public/
│   ├── index.html       # Single page
│   ├── css/style.css    # Dark theme UI
│   └── js/
│       ├── app.js       # Main orchestrator
│       ├── rtc.js       # Raw WebRTC connection
│       ├── transfer.js  # Chunked file send/receive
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
| `GET /api/transfers` | Last 50 transfer records |
| `GET /api/rooms` | Current room count (waiting vs paired) |

## Key design decisions

- **Raw WebRTC over PeerJS** — full control over ICE, SDP, and data channel config
- **Parallel connections** — each transfer is spread over 8 peer connections with independent congestion control, so packet loss doesn't stall the whole transfer
- **Back-pressure** — each connection is refilled as its buffer drains, and the sender never gets more than 64 MB ahead of what the receiver has stored
- **Pause / resume** — either side can pause; the send queue is kept to about half a second of data so it takes effect quickly
- **Resumable transfers** — if the connection drops, both sides reconnect automatically (for up to 5 min, with both tabs left open) and only the missing data is sent
- **Room TTL** — rooms auto-expire after 10 min of inactivity (active transfers keep theirs alive); reaper runs every 30s
- **Per-IP rate limiting** — max 10 rooms per IP, 100 API requests per 15 min
- **Transfer logging** — every transfer logged to SQLite with file size, duration, speed, status
