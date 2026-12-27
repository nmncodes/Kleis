/**
 * Raw WebRTC connection manager — no PeerJS.
 *
 * Simple API: create, set callbacks, call methods.
 * Handles RTCPeerConnection lifecycle, ICE, and data channels.
 */

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export class RTCConnection {
  constructor() {
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    /** Set to (candidate) => {} to relay ICE candidates via signaling. */
    this.onIceCandidate = null;

    /** Set to (channel) => {} to handle incoming data channels (receiver side). */
    this.onChannel = null;

    /** Set to () => {} to learn that the connection could not be made or was lost. */
    this.onFailed = null;

    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === 'failed') this.onFailed?.();
    };

    this.pc.onicecandidate = (e) => {
      if (e.candidate && this.onIceCandidate) {
        this.onIceCandidate(e.candidate);
      }
    };

    this.pc.ondatachannel = (e) => {
      e.channel.binaryType = 'arraybuffer';
      if (this.onChannel) this.onChannel(e.channel);
    };
  }

  get localDescription() {
    return this.pc.localDescription;
  }

  /** Largest data channel message both sides accept (known once connected). */
  get maxMessageSize() {
    return this.pc.sctp?.maxMessageSize;
  }

  /** Create an outgoing data channel. */
  createChannel(name) {
    const ch = this.pc.createDataChannel(name, { ordered: true });
    ch.binaryType = 'arraybuffer';
    return ch;
  }

  /** Create an SDP offer and set it as local description. Returns the SDP. */
  async createOffer() {
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    return this.pc.localDescription;
  }

  /** Accept a remote offer, create an answer, set local description. */
  async acceptOffer(sdp) {
    await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
  }

  /** Accept a remote answer. */
  async acceptAnswer(sdp) {
    await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
  }

  /** Add a remote ICE candidate. */
  async addIceCandidate(candidate) {
    try {
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {
      /* non-fatal */
    }
  }

  close() {
    try { this.pc.close(); } catch { /* */ }
  }
}
