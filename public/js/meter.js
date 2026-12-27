const WINDOW_MS = 5000;

/** Current speed over the last few seconds, and the time left at that speed. */
export class SpeedMeter {
  #samples = []; // { time, bytes }

  /** Start measuring afresh, e.g. after a pause. */
  reset(bytes) {
    this.#samples = [{ time: performance.now(), bytes }];
  }

  update(bytes) {
    const now = performance.now();
    this.#samples.push({ time: now, bytes });
    while (this.#samples.length > 2 && now - this.#samples[0].time > WINDOW_MS) this.#samples.shift();
  }

  /** Bytes per second; 0 until there's enough to go on. */
  get speed() {
    const first = this.#samples[0];
    const last = this.#samples.at(-1);
    const ms = last ? last.time - first.time : 0;
    return ms < 500 ? 0 : ((last.bytes - first.bytes) / ms) * 1000;
  }

  /** Milliseconds until `total` bytes are done, or null if unknown. */
  timeLeft(total) {
    const { speed } = this;
    return speed > 0 ? ((total - this.#samples.at(-1).bytes) / speed) * 1000 : null;
  }
}
