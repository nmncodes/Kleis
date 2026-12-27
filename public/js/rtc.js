/**
 * Raw WebRTC connection manager — no PeerJS.
 *
 * Simple API: create, set callbacks, call methods.
 * Handles RTCPeerConnection lifecycle, ICE, and data channels.
 */

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

let iceServers = DEFAULT_ICE_SERVERS;

/** Ask our server for the current STUN/TURN servers; keeps the last known ones on failure. */
export async function loadIceServers() {
  try {
    const res = await fetch('/api/ice', { signal: AbortSignal.timeout(5000) });
    if (res.ok) iceServers = (await res.json()).iceServers;
  } catch { /* offline or slow */ }
}

export class RTCConnection {
  constructor() {
    this.pc = new RTCPeerConnection({ iceServers });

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

  /** How the data travels: 'local' | 'internet' | 'relay' | 'direct' (can't tell which) | null. */
  async route() {
    const stats = [...(await this.pc.getStats()).values()];
    const byId = (id) => stats.find((s) => s.id === id);
    const transport = stats.find((s) => s.type === 'transport' && s.selectedCandidatePairId);
    const pair = transport ? byId(transport.selectedCandidatePairId)
      : stats.find((s) => s.type === 'candidate-pair' && (s.selected || (s.nominated && s.state === 'succeeded')));
    const local = byId(pair?.localCandidateId);
    const remote = byId(pair?.remoteCandidateId);
    if (!local || !remote) return null;
    if (local.candidateType === 'relay' || remote.candidateType === 'relay') return 'relay';
    // Browsers often hide the address actually used, but not the one STUN found.
    const own = stats.filter((c) => c.type === 'local-candidate' && c.candidateType !== 'relay')
      .map((c) => c.address);
    return routeTo(remote.address || '', own.filter((a) => a && !a.endsWith('.local')));
  }

  close() {
    try { this.pc.close(); } catch { /* */ }
  }
}

/** Where `remote` is, seen from a device with these addresses. When in doubt: 'direct'. */
export function routeTo(remote, ownAddresses) {
  if (!remote || remote.endsWith('.local')) return 'direct';
  if (/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(remote)) return 'local';
  if (/^(fe[89ab]|f[cd])/i.test(remote) || remote === '::1') return 'local';

  const isV6 = (address) => address.includes(':');
  const own = ownAddresses.filter((address) => isV6(address) === isV6(remote));
  if (!own.length) return 'direct';
  // Public IPv6 addresses are used even at home: the same /64 prefix means the same network.
  if (isV6(remote)) return own.some((a) => prefix64(a) === prefix64(remote)) ? 'local' : 'internet';
  // One public IPv4 address can be a home, or a whole neighbourhood behind a provider's NAT.
  return own.includes(remote) ? 'direct' : 'internet';
}

function prefix64(address) {
  const [head, tail] = address.toLowerCase().split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  if (tail !== undefined) while (start.length + end.length < 8) start.push('0');
  return [...start, ...end].slice(0, 4).map((g) => parseInt(g, 16)).join(':');
}
