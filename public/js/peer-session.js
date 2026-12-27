import { RTCConnection } from './rtc.js';

/** One attempt at connecting two browsers: several RTCConnections sharing a session id. */
export class PeerSession {
  /** send(msg) relays a signaling message to the peer. */
  constructor(id, send) {
    this.id = id;
    this.conns = [];
    this.send = send;
  }

  add(index) {
    const conn = new RTCConnection();
    conn.onIceCandidate = (candidate) => this.signal({ type: 'ice-candidate', candidate, conn: index });
    this.conns[index] = conn;
    return conn;
  }

  signal(msg) {
    this.send({ ...msg, session: this.id });
  }

  /** Apply an answer or ICE candidate; messages from older sessions are ignored. */
  async handle(msg) {
    if (msg.session !== this.id) return;
    const conn = this.conns[msg.conn];
    if (msg.type === 'answer') await conn?.acceptAnswer(msg.sdp);
    else if (msg.type === 'ice-candidate') await conn?.addIceCandidate(msg.candidate);
  }

  close({ afterMs = 0 } = {}) {
    if (afterMs) setTimeout(() => this.close(), afterMs);
    else this.conns.forEach((c) => c.close());
  }
}

export function randomId() {
  return Math.random().toString(36).slice(2);
}
