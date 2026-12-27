import { customAlphabet } from 'nanoid';
import { createHash, randomBytes } from 'crypto';

const generateCode = customAlphabet('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 6);

/**
 * In-memory room manager with TTL, per-IP limits, passwords, and resume support.
 *
 * Room lifecycle:
 *   1. Sender creates room (optionally with a password) → gets a 6-char code
 *   2. Receiver joins with code (and password if set) → paired
 *   3. Both peers exchange SDP/ICE via the room
 *   4. Room expires after TTL of inactivity or when both leave
 *
 * Resume: each peer gets a secret token to reclaim its own seat. While a
 *         transfer is unfinished the room survives for RESUME_GRACE_MS even
 *         if both peers drop off (e.g. their shared Wi-Fi went down).
 */
export class RoomManager {
  constructor({ ttlMs = 600_000, maxPerIp = 10, resumeGraceMs = 300_000 }) {
    this.rooms = new Map();
    this.ttlMs = ttlMs;
    this.maxPerIp = maxPerIp;
    this.resumeGraceMs = resumeGraceMs;
    this._reaper = setInterval(() => this._cleanup(), 30_000);
  }

  /**
   * Create a new room.
   * @param {string} ip       creator's IP
   * @param {string} [password]  optional room password (plain text — hashed here)
   * @returns {{ code: string } | { error: string }}
   */
  create(ip, password = null) {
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
      passwordHash: password ? hashPassword(password) : null,
      sender: null,
      receiver: null,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      transferId: null,
      // Resume state
      resuming: false,
      transferring: false,
      tokens: { sender: null, receiver: null },
      _resumeTimer: null,
    });

    return { code };
  }

  /**
   * Join a room. Returns the room or an error.
   * @param {string} code
   * @param {string} [password]
   */
  join(code, password = null) {
    const room = this.rooms.get(code.toUpperCase());
    if (!room) return { error: 'Room not found' };
    if (room.receiver && !room.resuming) return { error: 'Room is full' };

    // Password check
    if (room.passwordHash) {
      if (!password) return { error: 'Password required' };
      if (hashPassword(password) !== room.passwordHash) return { error: 'Wrong password' };
    }

    room.lastActivity = Date.now();
    return { room };
  }

  /** Issue the secret that lets this role reclaim its seat; replaces any earlier one. */
  issueToken(room, role) {
    room.tokens[role] = randomBytes(16).toString('hex');
    return room.tokens[role];
  }

  /** Reclaim a seat. Returns { room, role } or null. */
  resume(code, token) {
    const room = this.get(code);
    if (!room || typeof token !== 'string') return null;
    const role = ['sender', 'receiver'].find((r) => room.tokens[r] === token);
    if (!role) return null;
    clearTimeout(room._resumeTimer);
    room.resuming = false;
    return { room, role };
  }

  get(code) {
    const room = this.rooms.get(code.toUpperCase());
    if (room) room.lastActivity = Date.now();
    return room || null;
  }

  destroy(code) {
    const room = this.rooms.get(code.toUpperCase());
    if (room?._resumeTimer) clearTimeout(room._resumeTimer);
    this.rooms.delete(code.toUpperCase());
  }

  /**
   * Mark a peer as disconnected but keep the room alive for resume.
   * @param {string} code
   * @param {'sender'|'receiver'} role
   */
  peerDisconnected(code, role) {
    const room = this.get(code);
    if (!room) return;

    room[role] = null;
    room.resuming = true;

    // Clear existing timer
    if (room._resumeTimer) clearTimeout(room._resumeTimer);

    // If both gone with nothing to resume, destroy immediately
    if (!room.sender && !room.receiver && !room.transferring) {
      this.destroy(code);
      return;
    }

    // Keep room alive for resume grace period
    room._resumeTimer = setTimeout(() => {
      room.resuming = false;
      if (!room.sender && !room.receiver) this.destroy(code);
      // If one peer is still here, let normal cleanup handle it
    }, this.resumeGraceMs);
  }

  get size() { return this.rooms.size; }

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
        for (const ws of [room.sender, room.receiver]) {
          if (ws?.readyState === 1) {
            ws.send(JSON.stringify({ type: 'room-expired' }));
            ws.close(4001, 'Room expired');
          }
        }
        if (room._resumeTimer) clearTimeout(room._resumeTimer);
        this.rooms.delete(code);
      }
    }
  }

  dispose() { clearInterval(this._reaper); }
}

function hashPassword(pw) {
  return createHash('sha256').update(pw).digest('hex');
}
