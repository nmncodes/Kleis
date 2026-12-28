import { createReceiver, TransferStoppedError } from './transfer.js';
import { openStorage } from './storage.js';
import { PeerSession } from './peer-session.js';
import { TransferState, FAREWELL_MS } from './transfer-state.js';

/** Receives one batch of files, across as many reconnects as it takes. */
export class Inbound extends TransferState {
  files = [];      // [{ name, path, size }]
  downloads = [];  // what the browser was asked to download, see storage.js
  #answer = null;  // resolves the pending offer with a storage, or null to decline
  #receiver;

  /** send(msg) relays a signaling message to the sender. */
  constructor({ send, onChange, onDropped }) {
    super({ onChange, onDropped });
    this.send = send;
    this.#receiver = createReceiver({
      onOffer: (files) => new Promise((resolve) => {
        this.files = files;
        this.total = files.reduce((sum, f) => sum + f.size, 0);
        this.#answer = resolve;
        this.setState('offered');
      }),
      onStart: (_files, bytes) => this.begin(bytes, this.#receiver.setPaused),
      onProgress: (bytes) => this.progress(bytes),
      onPause: (paused) => this.showPaused(paused),
      onComplete: () => {
        this.bytes = this.total;
        this.complete();
      },
      onError: (err) => {
        this.error = err;
        this.session?.close({ afterMs: FAREWELL_MS });
        this.session = null;
        this.end('failed');
      },
    });
  }

  /**
   * Accept the offered files; call this directly from a click. Returns false if
   * the user closed the save dialog or refused access, in which case the offer still stands.
   */
  async accept(options) {
    let storage;
    try {
      storage = await openStorage(this.files, options);
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'NotAllowedError') return false;
      this.fail(err);
      return true;
    }
    if (this.state !== 'offered') return true; // the sender gave up meanwhile
    this.setState(this.session ? 'connecting' : 'reconnecting');
    this.downloads = storage.downloads || [];
    this.#answer(storage);
    return true;
  }

  decline() {
    if (this.state !== 'offered') return;
    this.#answer(null);
    this.error = new TransferStoppedError('You declined the files');
    this.session?.close({ afterMs: FAREWELL_MS });
    this.end('failed');
  }

  cancel() {
    this.fail(new TransferStoppedError('You cancelled the transfer'));
  }

  fail(err) {
    this.#receiver.fail(err);
  }

  async handle(msg) {
    if (msg.type !== 'offer') return this.session?.handle(msg);
    if (this.state === 'failed') return;

    if (this.session?.id !== msg.session) {
      this.session?.close();
      this.session = new PeerSession(msg.session, this.send);
      this.#receiver.attach();
    }
    const { session } = this;
    const isControl = msg.conn === 0;
    const conn = session.add(msg.conn);
    let channel = null;

    const lost = () => {
      if (this.session !== session || this.finished || this.state === 'waiting') return;
      // An unanswered offer stays on screen while we reconnect in the background.
      if (this.state !== 'offered') this.state = 'reconnecting';
      this.dropped();
      this.onChange();
    };
    conn.onChannel = (ch) => {
      channel = ch;
      ch.addEventListener('close', lost);
      this.#receiver.addChannel(ch, isControl);
      if (isControl) this.connected();
    };
    conn.onFailed = () => { if (isControl || channel?.readyState === 'open') lost(); };

    await conn.acceptOffer(msg.sdp);
    session.signal({ type: 'answer', sdp: conn.localDescription, conn: msg.conn });
  }
}
