import { WebSocketServer } from 'ws';

/**
 * WebSocket signaling server.
 *
 * Protocol (all messages are JSON):
 *
 *   Client → Server:
 *     { type: "create" }                        → create a room
 *     { type: "join", code: "ABC123" }           → join an existing room
 *     { type: "offer", sdp: ... }                → forward SDP offer to peer
 *     { type: "answer", sdp: ... }               → forward SDP answer to peer
 *     { type: "ice-candidate", candidate: ... }  → forward ICE candidate to peer
 *     { type: "transfer-start", fileName, fileSize, chunkSize }
 *     { type: "transfer-complete", chunks, durationMs, speedBps }
 *     { type: "transfer-failed", reason }
 *
 *   Server → Client:
 *     { type: "room-created", code: "ABC123" }
 *     { type: "room-joined", code: "ABC123" }
 *     { type: "peer-joined" }                    → sent to sender when receiver joins
 *     { type: "peer-left" }
 *     { type: "offer", sdp }
 *     { type: "answer", sdp }
 *     { type: "ice-candidate", candidate }
 *     { type: "error", message }
 *     { type: "room-expired" }
 */
export function createSignaling(httpServer, rooms, db) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  const insertTransfer = db.prepare(`
    INSERT INTO transfers (room_code, file_name, file_size, sender_ip, receiver_ip, status)
    VALUES (?, ?, ?, ?, ?, 'started')
  `);

  const completeTransfer = db.prepare(`
    UPDATE transfers
    SET chunks_sent = ?, duration_ms = ?, speed_bps = ?, status = 'completed'
    WHERE id = ?
  `);

  const failTransfer = db.prepare(`
    UPDATE transfers SET status = 'failed' WHERE id = ?
  `);

  wss.on('connection', (ws, req) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
             || req.socket.remoteAddress
             || 'unknown';

    let myRoom = null;
    let myRole = null; // 'sender' | 'receiver'

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return send(ws, { type: 'error', message: 'Invalid JSON' }); }

      switch (msg.type) {

        // ── Create room ──────────────────────────────────────────
        case 'create': {
          if (myRoom) return send(ws, { type: 'error', message: 'Already in a room' });
          const result = rooms.create(ip);
          if (result.error) return send(ws, { type: 'error', message: result.error });

          myRoom = result.code;
          myRole = 'sender';
          const room = rooms.get(myRoom);
          room.sender = ws;
          send(ws, { type: 'room-created', code: myRoom });
          break;
        }

        // ── Join room ────────────────────────────────────────────
        case 'join': {
          if (myRoom) return send(ws, { type: 'error', message: 'Already in a room' });
          const code = (msg.code || '').toUpperCase().trim();
          const room = rooms.get(code);
          if (!room)          return send(ws, { type: 'error', message: 'Room not found' });
          if (room.receiver)  return send(ws, { type: 'error', message: 'Room is full' });

          myRoom = code;
          myRole = 'receiver';
          room.receiver = ws;
          send(ws, { type: 'room-joined', code });

          // Tell sender the receiver arrived
          if (room.sender?.readyState === 1) {
            send(room.sender, { type: 'peer-joined' });
          }
          break;
        }

        // ── WebRTC signaling relay ───────────────────────────────
        case 'offer':
        case 'answer':
        case 'ice-candidate': {
          const room = myRoom && rooms.get(myRoom);
          if (!room) return send(ws, { type: 'error', message: 'Not in a room' });

          const peer = myRole === 'sender' ? room.receiver : room.sender;
          if (peer?.readyState === 1) {
            send(peer, msg); // Forward as-is
          }
          break;
        }

        // ── Transfer lifecycle ───────────────────────────────────
        case 'transfer-start': {
          const room = myRoom && rooms.get(myRoom);
          if (!room) return;
          try {
            const info = insertTransfer.run(
              myRoom,
              msg.fileName || 'unknown',
              msg.fileSize || 0,
              ip,
              myRole === 'sender' ? null : ip
            );
            room.transferId = info.lastInsertRowid;
          } catch { /* log silently */ }
          break;
        }

        case 'transfer-complete': {
          const room = myRoom && rooms.get(myRoom);
          if (!room?.transferId) return;
          try {
            completeTransfer.run(
              msg.chunks  || 0,
              msg.durationMs || 0,
              msg.speedBps   || 0,
              room.transferId
            );
          } catch { /* log silently */ }
          room.transferId = null;
          break;
        }

        case 'transfer-failed': {
          const room = myRoom && rooms.get(myRoom);
          if (!room?.transferId) return;
          try { failTransfer.run(room.transferId); } catch { /* */ }
          room.transferId = null;
          break;
        }

        default:
          send(ws, { type: 'error', message: `Unknown message type: ${msg.type}` });
      }
    });

    ws.on('close', () => {
      if (!myRoom) return;
      const room = rooms.get(myRoom);
      if (!room) return;

      // Tell peer
      const peer = myRole === 'sender' ? room.receiver : room.sender;
      if (peer?.readyState === 1) {
        send(peer, { type: 'peer-left' });
      }

      // Clean up
      if (myRole === 'sender') room.sender = null;
      else                     room.receiver = null;

      // If both gone, destroy room
      if (!room.sender && !room.receiver) {
        rooms.destroy(myRoom);
      }
    });

    ws.on('error', () => {}); // Prevent crash on broken pipe
  });

  return wss;
}

function send(ws, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}
