import { sendFiles, ConnectionLostError, TransferStoppedError } from './transfer.js';
import { generateKey } from './crypto.js';
import { loadIceServers } from './rtc.js';
import { PeerSession, randomId } from './peer-session.js';
import { TransferState, FAREWELL_MS } from './transfer-state.js';

const CONNECT_TIMEOUT_MS = 20_000;
/** A first attempt can fail for passing reasons: a phone waking up or changing networks. */
const MAX_ATTEMPTS = 3;
const BLOCKED = 'One of the two networks blocks direct connections. Put both devices on the same Wi-Fi or hotspot and try again.';

/** Sends a batch of files to one receiver, across as many reconnects as it takes. */
export class Outbound extends TransferState {
  #id = randomId();
  #key = null;
  #abort = null;
  #everConnected = false;
  attempts = 0; // at connecting for the first time

  /**
   * batch:   { files, paths, total }
   * lanes:   number of parallel connections (see transfer.js)
   * send:    (msg) relays a signaling message to this receiver
   * onFile:  (index, status)
   */
  constructor({ batch, lanes, send, onFile, onChange, onDropped }) {
    super({ onChange, onDropped });
    this.batch = batch;
    this.total = batch.total;
    this.lanes = lanes;
    this.send = send;
    this.onFile = onFile;
  }

  handle(msg) {
    return this.session?.handle(msg);
  }

  /** The receiver can be reached (again). Does nothing if the connection never broke. */
  peerOnline() {
    if (['waiting', 'connecting', 'reconnecting'].includes(this.state)) this.#connect().catch((err) => this.fail(err));
  }

  /** The server lost sight of the receiver. Until they're back, connecting is pointless. */
  peerOffline() {
    if (this.state !== 'connecting') return;
    this.session?.close();
    this.session = null;
    this.attempts = 0;
    this.setState('waiting');
  }

  cancel() {
    this.fail(Object.assign(new TransferStoppedError('You cancelled the transfer'),
      { receiverMessage: 'The sender cancelled the transfer' }));
  }

  fail(err) {
    if (this.finished) return;
    this.error = err;
    this.#abort?.abort(err);
    this.session?.close({ afterMs: FAREWELL_MS });
    this.session = null;
    this.send({ type: 'transfer-failed', message: err.receiverMessage });
    this.end('failed');
  }

  async #connect() {
    this.session?.close();
    const session = new PeerSession(randomId(), this.send);
    const abort = new AbortController();
    this.session = session;
    this.#abort = abort;
    if (this.state !== 'reconnecting') {
      this.attempts++;
      this.setState('connecting');
      if (this.attempts > 1) await loadIceServers();
    }
    this.#key ??= await generateKey();
    if (this.session !== session) return;

    const lost = (reason) => abort.abort(new ConnectionLostError(reason));
    const channels = Array.from({ length: this.lanes }, (_, i) => {
      const conn = session.add(i);
      const channel = conn.createChannel('file-transfer');
      // Extra connections that never came up are fine; the rest carry the load.
      conn.onFailed = () => { if (i === 0 || channel.readyState === 'open') lost('Connection failed'); };
      return channel;
    });

    const timer = setTimeout(() => lost('Timed out'), CONNECT_TIMEOUT_MS);
    channels[0].addEventListener('open', () => {
      clearTimeout(timer);
      this.#everConnected = true;
      this.connected();
    });

    const { files, paths } = this.batch;
    const sending = sendFiles(files, channels, {
      paths,
      transferId: this.#id,
      key: this.#key,
      maxMessageSize: () => session.conns[0].maxMessageSize,
      signal: abort.signal,
      paused: this.paused,
      onOffered: () => { if (!this.started) this.setState('offered'); },
      onStart: (bytes, setPaused) => {
        if (!this.started) this.send({ type: 'transfer-start', fileSize: this.total, fileCount: files.length });
        this.begin(bytes, setPaused);
      },
      onPause: (paused) => this.showPaused(paused),
      onFileStart: (index) => this.onFile(index, 'sending'),
      onFileComplete: (index) => this.onFile(index, 'done'),
      onProgress: (bytes) => this.progress(bytes),
    });

    session.conns.forEach(async (conn, i) => {
      try {
        session.signal({ type: 'offer', sdp: await conn.createOffer(), conn: i });
      } catch (err) {
        if (i === 0) abort.abort(err);
      }
    });

    try {
      await sending;
      if (this.session !== session) return;
      session.close();
      this.session = null;
      this.bytes = this.total;
      this.complete(() => this.send({
        type: 'transfer-complete',
        chunks: 0,
        durationMs: this.durationMs,
        speedBps: Math.round((this.total / this.durationMs) * 1000),
        fileCount: files.length,
        totalBytes: this.total,
      }));
    } catch (err) {
      if (this.session !== session) return; // replaced by a newer attempt, or already over
      if (!(err instanceof ConnectionLostError)) {
        this.fail(err);
      } else if (this.#everConnected) {
        this.state = 'reconnecting';
        this.dropped();
        this.onChange();
      } else if (this.attempts < MAX_ATTEMPTS) {
        session.close();
        this.session = null;
        this.onDropped(); // finds the receiver again, which calls peerOnline()
      } else {
        this.fail(Object.assign(
          new Error(`Could not connect to the receiver. ${BLOCKED} The receiver can then reopen the link while this page stays open.`),
          { receiverMessage: `Could not connect to the sender. ${BLOCKED} Then press “Start again” and join once more.` }));
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
