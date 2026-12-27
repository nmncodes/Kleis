import { SpeedMeter } from './meter.js';

/** How long to keep trying to resume; the server holds seats for RESUME_GRACE_MS. */
const RESUME_WINDOW_MS = 300_000;
const ROUTE_CHECK_MS = 3000;
/** Lets a final "cancelled" or error message out before the connections close. */
export const FAREWELL_MS = 1000;

/**
 * What sending to one receiver and receiving have in common: progress, pausing,
 * and surviving lost connections.
 *
 * state: 'waiting' | 'connecting' | 'offered' | 'active' | 'reconnecting' | 'done' | 'failed'
 */
export class TransferState {
  state = 'waiting';
  total = 0;
  bytes = 0;
  route = null;
  error = null;
  session = null;
  durationMs = 0;

  #meter = new SpeedMeter();
  #startedAt = 0;
  #pausedAt = 0;
  #sendPause = null;
  #giveUpTimer = null;
  #routeTimer = null;

  constructor({ onChange, onDropped }) {
    this.onChange = onChange;
    this.onDropped = onDropped; // the app should reconnect to the server and find the peer again
  }

  get finished() { return this.state === 'done' || this.state === 'failed'; }
  get started() { return this.#startedAt > 0; }
  get paused() { return this.#pausedAt > 0; }
  get speed() { return this.state === 'active' && !this.paused ? this.#meter.speed : 0; }
  get timeLeft() { return this.speed ? this.#meter.timeLeft(this.total) : null; }

  setState(state) {
    this.state = state;
    this.onChange();
  }

  /** Data starts flowing: a new transfer, or an interrupted one that already has some bytes. */
  begin(bytes, sendPause) {
    this.#startedAt ||= Date.now();
    this.#sendPause = sendPause;
    this.bytes = bytes;
    this.#meter.reset(bytes);
    this.connected();
    this.setState('active');

    clearInterval(this.#routeTimer);
    const checkRoute = async () => {
      const route = await this.session?.conns[0]?.route().catch(() => null);
      if (route && route !== this.route) { this.route = route; this.onChange(); }
    };
    checkRoute();
    this.#routeTimer = setInterval(checkRoute, ROUTE_CHECK_MS);
  }

  progress(bytes) {
    this.bytes = bytes;
    this.#meter.update(bytes);
    this.onChange();
  }

  /** Our own Pause button. */
  setPaused(paused) {
    if (this.state !== 'active' || paused === this.paused) return;
    this.showPaused(paused);
    this.#sendPause?.(paused);
  }

  /** Someone, here or on the other side, paused or continued. */
  showPaused(paused) {
    if (this.finished || paused === this.paused) return;
    if (paused) {
      this.#pausedAt = Date.now();
    } else {
      this.#startedAt += Date.now() - this.#pausedAt; // paused time doesn't count
      this.#pausedAt = 0;
      this.#meter.reset(this.bytes);
    }
    this.onChange();
  }

  /** The peer connection is up (again). */
  connected() {
    clearTimeout(this.#giveUpTimer);
    this.#giveUpTimer = null;
  }

  /** The peer connection was lost: wait for a new one, but not forever. */
  dropped() {
    this.session?.close();
    this.session = null;
    this.#giveUpTimer ??= setTimeout(
      () => this.fail(new Error('Connection lost and could not be restored')), RESUME_WINDOW_MS);
    this.onDropped();
  }

  /** report() runs before anyone hears it's done, because the app may then leave the room. */
  complete(report) {
    this.durationMs = Math.max(1, Date.now() - this.#startedAt);
    report?.();
    this.end('done');
  }

  end(state) {
    clearTimeout(this.#giveUpTimer);
    clearInterval(this.#routeTimer);
    this.setState(state);
  }
}
