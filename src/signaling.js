import { WebSocketServer } from 'ws';
import { send, isOnline } from './rooms.js';

/** A phone that sleeps or changes networks leaves a socket that only looks alive. */
const HEARTBEAT_MS = 25_000;

/**
 * WebSocket signaling server.
 *
 * Protocol (all messages are JSON). `peer` identifies a receiver; the sender
 * names the receiver it means, and the server fills it in on the way back.
 *
 *   Client → Server:
 *     { type: "create", password?, multi? }          → create a room (multi: several receivers)
 *     { type: "join", code, password? }              → join an existing room
 *     { type: "resume", code, token }                → reclaim our seat after a dropped connection
 *     { type: "leave", reason? }                     → leave for good; ends the room if we're the sender
 *     { type: "ping" }                               → keep the room (and host) alive; answered with "pong"
 *     { type: "offer" | "answer" | "ice-candidate", peer, … }   → forwarded to the peer
 *     { type: "transfer-start", peer, fileSize, fileCount }
 *     { type: "transfer-complete", peer, chunks, durationMs, speedBps, fileCount, totalBytes }
 *     { type: "transfer-failed", peer, message? }     → logged, and passed on to the receiver
 *
 *   Server → Client:
 *     { type: "room-created", code, token, hasPassword, multi }
 *     { type: "room-joined", code, token }
 *     { type: "room-resumed", peers: [{ id, online }] }
 *     { type: "resume-failed" }
 *     { type: "peer-joined", peer }
 *     { type: "peer-left", peer }                    → connection dropped, may come back
 *     { type: "peer-resumed", peer }
 *     { type: "peer-gone", peer, reason }            → won't come back
 *     { type: "offer" | "answer" | "ice-candidate", peer, … }
 *     { type: "transfer-failed", message? }         → the sender gave up
 *     { type: "error", message }
 *     { type: "room-expired" }
 *     { type: "pong" }
 */
export function createSignaling(httpServer, rooms, db) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  // Deliberately no file names or IP addresses: the site promises not to record them.
  const insertTransfer = db.prepare(`
    INSERT INTO transfers (room_code, file_name, file_size, file_count, status)
    VALUES (?, '', ?, ?, 'started')
  `);

  const completeTransfer = db.prepare(`
    UPDATE transfers
    SET chunks_sent = ?, duration_ms = ?, speed_bps = ?, status = 'completed',
        file_count = COALESCE(?, file_count), total_bytes = COALESCE(?, total_bytes)
    WHERE id = ?
  `);

  const failTransfer = db.prepare(`
    UPDATE transfers SET status = 'failed' WHERE id = ?
  `);

  const markFailed = (id) => {
    try { failTransfer.run(id); } catch { /* the log is not essential */ }
  };

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  wss.on('close', () => clearInterval(heartbeat));

  rooms.onDestroy = (room) => room.transfers.forEach(markFailed);

  wss.on('connection', (ws, req) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
             || req.socket.remoteAddress
             || 'unknown';

    ws.on('pong', () => { ws.isAlive = true; });

    let room = null;
    let seat = null;

    const sitDown = (newRoom, newSeat) => {
      room = newRoom;
      seat = newSeat;
      // After a network change the old socket can look alive for minutes; replace it.
      const oldSocket = seat.ws;
      seat.ws = ws;
      oldSocket?.close();
    };

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { /* handled below */ }
      if (!msg || typeof msg !== 'object') return send(ws, { type: 'error', message: 'Invalid JSON' });

      if (seat) {
        if (seat.ws !== ws || !rooms.get(room.code)) return; // replaced, or the room is gone
      } else if (!['create', 'join', 'resume', 'ping', 'leave'].includes(msg.type)) {
        return send(ws, { type: 'error', message: 'Not in a room' });
      }
      if (seat && ['create', 'join', 'resume'].includes(msg.type)) {
        return send(ws, { type: 'error', message: 'Already in a room' });
      }

      // The receiver a sender's message is about
      const target = seat?.role === 'sender' ? room.receivers.get(msg.peer) : null;

      switch (msg.type) {

        case 'create': {
          const result = rooms.create(ip, msg.password || null, msg.multi === true);
          if (result.error) return send(ws, { type: 'error', message: result.error });
          sitDown(result.room, result.room.sender);
          send(ws, {
            type: 'room-created',
            code: room.code,
            token: seat.token,
            hasPassword: !!room.passwordHash,
            multi: room.maxReceivers > 1,
          });
          break;
        }

        case 'join': {
          const result = rooms.join(msg.code, msg.password || null);
          if (result.error) return send(ws, { type: 'error', message: result.error });
          sitDown(result.room, result.seat);
          send(ws, { type: 'room-joined', code: room.code, token: seat.token });
          send(room.sender.ws, { type: 'peer-joined', peer: seat.id });
          break;
        }

        case 'resume': {
          const result = rooms.resume(msg.code, msg.token);
          if (!result) return send(ws, { type: 'resume-failed' });
          sitDown(result.room, result.seat);
          const others = seat.role === 'sender' ? [...room.receivers.values()] : [room.sender];
          send(ws, {
            type: 'room-resumed',
            peers: others.map((s) => ({ id: s.id, online: isOnline(s) })),
          });
          rooms.notifyOthers(room, seat, { type: 'peer-resumed', peer: seat.id });
          break;
        }

        case 'leave': {
          if (!seat) return;
          const leaving = seat;
          leaving.ws = null;
          seat = null;
          rooms.removeSeat(room, leaving, msg.reason === 'cancelled' ? 'cancelled' : 'left');
          break;
        }

        case 'ping': // rooms.get() above already refreshed lastActivity
          send(ws, { type: 'pong' });
          break;

        // ── WebRTC signaling relay ───────────────────────────────
        case 'offer':
        case 'answer':
        case 'ice-candidate': {
          const to = seat.role === 'sender' ? target : room.sender;
          const peer = seat.role === 'sender' ? msg.peer : seat.id;
          if (to) send(to.ws, { ...msg, peer });
          break;
        }

        // ── Transfer log (reported by the sender, one per receiver) ──
        case 'transfer-start': {
          if (!target) return;
          try {
            room.transfers.set(target.id, insertTransfer.run(
              room.code, number(msg.fileSize), number(msg.fileCount) || 1).lastInsertRowid);
          } catch { /* log silently */ }
          break;
        }

        case 'transfer-complete': {
          const id = seat.role === 'sender' && room.transfers.get(msg.peer);
          if (!id) return;
          try {
            completeTransfer.run(
              number(msg.chunks), number(msg.durationMs), number(msg.speedBps),
              number(msg.fileCount) || null, number(msg.totalBytes) || null, id);
          } catch { /* log silently */ }
          room.transfers.delete(msg.peer);
          break;
        }

        case 'transfer-failed': {
          // The two browsers may never have connected, so this can be the only way to tell them.
          if (target) send(target.ws, { type: 'transfer-failed', message: String(msg.message || '').slice(0, 300) });
          const id = seat.role === 'sender' && room.transfers.get(msg.peer);
          if (!id) return;
          markFailed(id);
          room.transfers.delete(msg.peer);
          break;
        }

        default:
          send(ws, { type: 'error', message: 'Unknown message type' });
      }
    });

    ws.on('close', () => {
      // Ignore if the room is gone or this seat was already reclaimed or given up
      if (!seat || seat.ws !== ws || rooms.rooms.get(room.code) !== room) return;
      rooms.holdSeat(room, seat);
    });

    ws.on('error', () => {});
  });

  return wss;
}

function number(value) {
  const n = Math.round(Number(value));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
