import { customAlphabet } from 'nanoid';
import { createHash, randomBytes } from 'crypto';

const generateCode = customAlphabet('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 6);
const generatePeerId = customAlphabet('abcdefghjkmnpqrstuvwxyz23456789', 8);

/**
 * In-memory room manager with TTL, per-IP limits, passwords, and resume support.
 *
 * Room lifecycle:
 *   1. Sender creates room (optionally with a password) → gets a 6-char code
 *   2. One receiver — or several, if the sender allowed it — joins with the code
 *   3. Peers exchange SDP/ICE via the room
 *   4. Room ends when the sender leaves, or after TTL of inactivity
 *
 * Everyone in a room holds a "seat": { id, role, ws, token, timer }.
 * When a connection drops, the seat is held for RESUME_GRACE_MS so its owner can
 * reclaim it with the secret token. Shared Wi-Fi can go down, and phones
 * disconnect a sender who switches to another app to share the link.
 */
export class RoomManager {
  constructor({ ttlMs = 600_000, maxPerIp = 50, resumeGraceMs = 300_000, maxReceivers = 8 }) {
    this.rooms = new Map();
    this.ttlMs = ttlMs;
    this.maxPerIp = maxPerIp;
    this.resumeGraceMs = resumeGraceMs;
    this.maxReceivers = maxReceivers;
    this.onDestroy = null; // called with every room that ends
    this._reaper = setInterval(() => this._cleanup(), 30_000);
  }

  /**
   * Create a new room.
   * @param {string} ip          creator's IP
   * @param {string} [password]  optional room password (plain text — hashed here)
   * @param {boolean} [multi]    allow several receivers
   * @returns {{ room: object } | { error: string }}
   */
  create(ip, password = null, multi = false) {
    let count = 0;
    for (const room of this.rooms.values()) {
      if (room.creatorIp === ip) count++;
    }
    if (count >= this.maxPerIp) {
      return { error: `Too many active rooms (max ${this.maxPerIp})` };
    }

    let code;
    do { code = generateCode(); } while (this.rooms.has(code));

    const room = {
      code,
      creatorIp: ip,
      passwordHash: password ? hashPassword(password) : null,
      maxReceivers: multi ? this.maxReceivers : 1,
      sender: newSeat('sender'),
      receivers: new Map(), // seat id → seat
      transfers: new Map(), // receiver's seat id → row in the transfer log, while unfinished
      createdAt: Date.now(),
      lastActivity: Date.now(),
    };
    this.rooms.set(code, room);
    return { room };
  }

  /** Take a receiver seat. Returns { room, seat } or { error }. */
  join(code, password = null) {
    const room = this.get(code);
    if (!room) return { error: 'Room not found' };

    if (room.passwordHash) {
      if (!password) return { error: 'Password required' };
      if (hashPassword(password) !== room.passwordHash) return { error: 'Wrong password' };
    }

    if (room.receivers.size >= room.maxReceivers) {
      // Someone who reloaded the page comes back as a newcomer: let them replace a dropped seat.
      const dropped = [...room.receivers.values()].find((s) => !isOnline(s));
      if (!dropped) return { error: 'Room is full' };
      this.removeSeat(room, dropped, 'replaced');
    }

    const seat = newSeat('receiver');
    room.receivers.set(seat.id, seat);
    return { room, seat };
  }

  /** Reclaim a seat after a dropped connection. Returns { room, seat } or null. */
  resume(code, token) {
    const room = this.get(code);
    if (!room || typeof token !== 'string') return null;
    const seat = [room.sender, ...room.receivers.values()].find((s) => s.token === token);
    if (!seat) return null;
    clearTimeout(seat.timer);
    return { room, seat };
  }

  get(code) {
    const room = this.rooms.get(String(code || '').toUpperCase().trim());
    if (room) room.lastActivity = Date.now();
    return room || null;
  }

  /** The seat's connection dropped: hold it for a while in case its owner returns. */
  holdSeat(room, seat) {
    seat.ws = null;
    clearTimeout(seat.timer);
    seat.timer = setTimeout(() => this.removeSeat(room, seat, 'timeout'), this.resumeGraceMs);
    this.notifyOthers(room, seat, { type: 'peer-left', peer: seat.id });
  }

  /**
   * Give up a seat for good. The room can't go on without its sender.
   * reason: 'left' | 'cancelled' | 'timeout' | 'replaced'
   */
  removeSeat(room, seat, reason) {
    clearTimeout(seat.timer);
    this.notifyOthers(room, seat, { type: 'peer-gone', peer: seat.id, reason });
    if (seat.role === 'sender') this.destroy(room.code);
    else room.receivers.delete(seat.id);
  }

  notifyOthers(room, seat, msg) {
    const others = seat.role === 'sender' ? room.receivers.values() : [room.sender];
    for (const other of others) send(other.ws, msg);
  }

  /** Forget a room, optionally telling everyone in it and disconnecting them. */
  destroy(code, farewell = null) {
    const room = this.rooms.get(String(code).toUpperCase());
    if (!room) return;
    this.rooms.delete(room.code);
    this.onDestroy?.(room);
    for (const seat of [room.sender, ...room.receivers.values()]) {
      clearTimeout(seat.timer);
      if (farewell) {
        send(seat.ws, farewell);
        seat.ws?.close(4001, 'Room closed');
      }
    }
  }

  get size() { return this.rooms.size; }

  snapshot() {
    let waiting = 0, paired = 0;
    for (const r of this.rooms.values()) {
      if (isOnline(r.sender) && [...r.receivers.values()].some(isOnline)) paired++;
      else waiting++;
    }
    return { total: this.rooms.size, waiting, paired };
  }

  _cleanup() {
    const now = Date.now();
    for (const [code, room] of this.rooms) {
      if (now - room.lastActivity > this.ttlMs) this.destroy(code, { type: 'room-expired' });
    }
  }

  dispose() { clearInterval(this._reaper); }
}

export function send(ws, data) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(data));
}

export function isOnline(seat) {
  return seat.ws?.readyState === 1;
}

function newSeat(role) {
  return {
    id: role === 'sender' ? 'sender' : generatePeerId(),
    role,
    ws: null,
    token: randomBytes(16).toString('hex'),
    timer: null,
  };
}

function hashPassword(pw) {
  return createHash('sha256').update(String(pw)).digest('hex');
}
