import { WebSocketServer } from 'ws';

/**
 * WebSocket signaling server.
 *
 * Protocol (all messages are JSON):
 *
 *   Client → Server:
 *     { type: "create", password? }                → create a room (optionally password-protected)
 *     { type: "join", code, password? }             → join an existing room
 *     { type: "offer", sdp }                        → forward SDP offer to peer
 *     { type: "answer", sdp }                       → forward SDP answer to peer
 *     { type: "ice-candidate", candidate }           → forward ICE candidate to peer
 *     { type: "transfer-start", fileName, fileSize, fileCount }
 *     { type: "transfer-complete", chunks, durationMs, speedBps, fileCount, totalBytes }
 *     { type: "transfer-failed", reason }
 *     { type: "ping" }                               → keep the room (and host) alive during a transfer
 *     { type: "resume", code, token }               → reclaim our seat after a dropped connection
 *
 *   Server → Client:
 *     { type: "room-created", code, token, hasPassword }
 *     { type: "room-joined", code, token }
 *     { type: "room-resumed", peerOnline }
 *     { type: "resume-failed" }
 *     { type: "peer-joined" }
 *     { type: "peer-left", resumable }
 *     { type: "peer-resumed" }
 *     { type: "offer", sdp }
 *     { type: "answer", sdp }
 *     { type: "ice-candidate", candidate }
 *     { type: "error", message }
 *     { type: "room-expired" }
 */
export function createSignaling(httpServer, rooms, db) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  const insertTransfer = db.prepare(`
    INSERT INTO transfers (room_code, file_name, file_size, file_count, sender_ip, receiver_ip, status)
    VALUES (?, ?, ?, ?, ?, ?, 'started')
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

  wss.on('connection', (ws, req) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
             || req.socket.remoteAddress
             || 'unknown';

    let myRoom = null;
    let myRole = null;

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return send(ws, { type: 'error', message: 'Invalid JSON' }); }

      switch (msg.type) {

        // ── Create room ──────────────────────────────────────────
        case 'create': {
          if (myRoom) return send(ws, { type: 'error', message: 'Already in a room' });
          const result = rooms.create(ip, msg.password || null);
          if (result.error) return send(ws, { type: 'error', message: result.error });

          myRoom = result.code;
          myRole = 'sender';
          const room = rooms.get(myRoom);
          room.sender = ws;
          send(ws, { type: 'room-created', code: myRoom, token: rooms.issueToken(room, myRole), hasPassword: !!msg.password });
          break;
        }

        // ── Join room ────────────────────────────────────────────
        case 'join': {
          if (myRoom) return send(ws, { type: 'error', message: 'Already in a room' });
          const code = (msg.code || '').toUpperCase().trim();
          const result = rooms.join(code, msg.password || null);
          if (result.error) return send(ws, { type: 'error', message: result.error });

          const room = result.room;
          myRoom = code;
          myRole = 'receiver';
          room.receiver = ws;
          room.resuming = false;
          room.transferring = false; // a newcomer has nothing to resume
          send(ws, { type: 'room-joined', code, token: rooms.issueToken(room, myRole) });

          if (room.sender?.readyState === 1) {
            send(room.sender, { type: 'peer-joined' });
          }
          break;
        }

        // ── Resume — reclaim a seat in an existing room ──────────
        case 'resume': {
          if (myRoom) return send(ws, { type: 'error', message: 'Already in a room' });
          const code = String(msg.code || '').toUpperCase().trim();
          const result = rooms.resume(code, msg.token);
          if (!result) return send(ws, { type: 'resume-failed' });

          const { room, role } = result;
          // After a network change the old socket can look alive for minutes; replace it.
          const oldSocket = room[role];
          room[role] = ws;
          myRoom = code;
          myRole = role;
          oldSocket?.close();

          const peer = role === 'sender' ? room.receiver : room.sender;
          const peerOnline = peer?.readyState === 1;
          send(ws, { type: 'room-resumed', peerOnline });
          if (peerOnline) send(peer, { type: 'peer-resumed' });
          break;
        }

        // ── WebRTC signaling relay ───────────────────────────────
        case 'offer':
        case 'answer':
        case 'ice-candidate': {
          const room = myRoom && rooms.get(myRoom);
          if (!room) return send(ws, { type: 'error', message: 'Not in a room' });

          const peer = myRole === 'sender' ? room.receiver : room.sender;
          if (peer?.readyState === 1) send(peer, msg);
          break;
        }

        // ── Keep-alive — rooms.get() refreshes lastActivity ──────
        case 'ping':
          if (myRoom) rooms.get(myRoom);
          break;

        // ── Transfer lifecycle ───────────────────────────────────
        case 'transfer-start': {
          const room = myRoom && rooms.get(myRoom);
          if (!room) return;
          room.transferring = true;
          try {
            const info = insertTransfer.run(
              myRoom,
              msg.fileName || 'batch',
              msg.fileSize || 0,
              msg.fileCount || 1,
              ip,
              myRole === 'sender' ? null : ip
            );
            room.transferId = info.lastInsertRowid;
          } catch { /* log silently */ }
          break;
        }

        case 'transfer-complete': {
          const room = myRoom && rooms.get(myRoom);
          if (room) room.transferring = false;
          if (!room?.transferId) return;
          try {
            completeTransfer.run(
              msg.chunks || 0,
              msg.durationMs || 0,
              msg.speedBps || 0,
              msg.fileCount || null,
              msg.totalBytes || null,
              room.transferId
            );
          } catch { /* log silently */ }
          room.transferId = null;
          break;
        }

        case 'transfer-failed': {
          const room = myRoom && rooms.get(myRoom);
          if (room) room.transferring = false;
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
      if (room?.[myRole] !== ws) return; // gone, or this seat was already reclaimed

      const peer = myRole === 'sender' ? room.receiver : room.sender;

      // Use resume-aware disconnect
      rooms.peerDisconnected(myRoom, myRole);

      // Tell remaining peer (with resumable flag)
      if (peer?.readyState === 1) {
        send(peer, { type: 'peer-left', resumable: true });
      }
    });

    ws.on('error', () => {});
  });

  return wss;
}

function send(ws, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}
