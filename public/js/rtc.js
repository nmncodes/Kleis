/**
 * Raw WebRTC connection manager — no PeerJS.
 *
 * Handles:
 *   - RTCPeerConnection lifecycle (offer / answer / ICE)
 *   - RTCDataChannel for binary transfer
 *   - Adaptive chunk sizing based on measured throughput
 */

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const INITIAL_CHUNK_SIZE = 64 * 1024; // 64 KB
const MIN_CHUNK_SIZE     = 16 * 1024;
const MAX_CHUNK_SIZE     = 256 * 1024;
const BUFFER_THRESHOLD   = 1024 * 1024; // 1 MB — pause sending if buffered > this

export class RTCConnection {
  /**
   * @param {object}   signaler          – WebSocket wrapper with send(msg) + on(type, cb)
   * @param {boolean}  isSender
   * @param {function} onChannel         – called with RTCDataChannel when open
   * @param {function} onDisconnect
   */
  constructor(signaler, isSender, onChannel, onDisconnect) {
    this.signaler = signaler;
    this.isSender = isSender;
    this.onChannel = onChannel;
    this.onDisconnect = onDisconnect;

    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.channel = null;
    this.chunkSize = INITIAL_CHUNK_SIZE;

    // ── ICE candidates → relay via signaling ────────────────────
    this.pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.signaler.send({ type: 'ice-candidate', candidate: e.candidate });
      }
    };

    // ── Connection state ────────────────────────────────────────
    this.pc.onconnectionstatechange = () => {
      const s = this.pc.connectionState;
      if (s === 'disconnected' || s === 'failed' || s === 'closed') {
        this.onDisconnect?.();
      }
    };

    // ── Signaling listeners ─────────────────────────────────────
    this.signaler.on('offer', async (msg) => {
      await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      this.signaler.send({ type: 'answer', sdp: this.pc.localDescription });
    });

    this.signaler.on('answer', async (msg) => {
      await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
    });

    this.signaler.on('ice-candidate', async (msg) => {
      try { await this.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); }
      catch { /* non-fatal */ }
    });

    // ── If receiver, listen for incoming data channel ────────────
    if (!isSender) {
      this.pc.ondatachannel = (e) => {
        this.channel = e.channel;
        this.channel.binaryType = 'arraybuffer';
        this.onChannel(this.channel);
      };
    }
  }

  /** Sender calls this after peer joins to kick off the handshake. */
  async initiateOffer() {
    // Create data channel (sender creates, receiver listens)
    this.channel = this.pc.createDataChannel('file-transfer', {
      ordered: true,
    });
    this.channel.binaryType = 'arraybuffer';
    this.onChannel(this.channel);

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.signaler.send({ type: 'offer', sdp: this.pc.localDescription });
  }

  /** Current adaptive chunk size. */
  getChunkSize() { return this.chunkSize; }

  /**
   * Adapt chunk size based on measured throughput.
   * @param {number} bytesSent
   * @param {number} elapsedMs
   */
  adaptChunkSize(bytesSent, elapsedMs) {
    if (elapsedMs <= 0) return;
    const bps = (bytesSent / elapsedMs) * 1000;
    // If > 2 MB/s, grow chunks; if < 500 KB/s, shrink
    if (bps > 2_000_000) {
      this.chunkSize = Math.min(this.chunkSize * 2, MAX_CHUNK_SIZE);
    } else if (bps < 500_000) {
      this.chunkSize = Math.max(Math.floor(this.chunkSize / 2), MIN_CHUNK_SIZE);
    }
  }

  /** Whether the data channel's send buffer is overloaded. */
  isBufferFull() {
    return (this.channel?.bufferedAmount ?? 0) > BUFFER_THRESHOLD;
  }

  close() {
    this.channel?.close();
    this.pc.close();
  }
}
