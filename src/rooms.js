import { customAlphabet } from 'nanoid';

const generateCode = customAlphabet('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 6);

/**
 * In-memory room manager with TTL and per-IP limits.
 *
 * Room lifecycle:
 *   1. Sender creates room → gets a 6-char code
 *   2. Receiver joins with that code → paired
 *   3. Both peers exchange SDP/ICE via the room
 *   4. Room expires after TTL of inactivity or when both leave
 */
export class RoomManager {
  /** @param {{ ttlMs: number, maxPerIp: number }} opts */
  constructor({ ttlMs = 600_000, maxPerIp = 10 }) {
    /** @type {Map<string, Room>} */
    this.rooms = new Map();
    this.ttlMs = ttlMs;
    this.maxPerIp = maxPerIp;

    // Reap expired rooms every 30s
    this._reaper = setInterval(() => this._cleanup(), 30_000);
  }

  /**
   * Create a new room. Returns the room code.
   * @param {string} ip  creator's IP
   * @returns {{ code: string } | { error: string }}
   */
  create(ip) {
    // Per-IP cap
    let count = 0;
    for (const room of this.rooms.values()) {
      if (room.creatorIp === ip) count++;
    }
    if (count >= this.maxPerIp) {
      return { error: `Too many active rooms (max ${this.maxPerIp})` };
    }

    let code;
    do { code = generateCode(); } while (this.rooms.has(code));

    this.rooms.set(code, {
      code,
      creatorIp: ip,
      sender: null,       // WebSocket
      receiver: null,     // WebSocket
      createdAt: Date.now(),
      lastActivity: Date.now(),
      transferId: null,   // DB row id once transfer starts
    });

    return { code };
  }

  /** @param {string} code */
  get(code) {
    const room = this.rooms.get(code.toUpperCase());
    if (room) room.lastActivity = Date.now();
    return room || null;
  }

  /** @param {string} code */
  destroy(code) {
    this.rooms.delete(code.toUpperCase());
  }

  /** Number of active rooms */
  get size() {
    return this.rooms.size;
  }

  /** Rooms grouped by status */
  snapshot() {
    let waiting = 0, paired = 0;
    for (const r of this.rooms.values()) {
      if (r.sender && r.receiver) paired++;
      else waiting++;
    }
    return { total: this.rooms.size, waiting, paired };
  }

  _cleanup() {
    const now = Date.now();
    for (const [code, room] of this.rooms) {
      if (now - room.lastActivity > this.ttlMs) {
        // Notify any remaining peer
        for (const ws of [room.sender, room.receiver]) {
          if (ws?.readyState === 1) {
            ws.send(JSON.stringify({ type: 'room-expired' }));
            ws.close(4001, 'Room expired');
          }
        }
        this.rooms.delete(code);
      }
    }
  }

  dispose() {
    clearInterval(this._reaper);
  }
}
