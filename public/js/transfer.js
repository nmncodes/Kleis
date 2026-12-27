/**
 * Parallel chunked file transfer over several RTCDataChannels ("lanes").
 *
 * Each lane lives on its own RTCPeerConnection, so each has its own congestion
 * control: packet loss on one lane only slows that lane. (Several channels on
 * a single connection would share one congestion window and gain nothing.)
 *
 * Lane 0 also carries the JSON control messages:
 *
 *   Sender → receiver
 *     { type: "files", files: [{ name, size }] }   — repeated for long lists
 *     { type: "start", transferId, key: JWK }
 *     { type: "error", message }
 *     { type: "pause", paused }         — the current state, whenever it changes
 *   Receiver → sender
 *     { type: "have", files: [[fileIndex, [[start, end], …]], …] }   — only when resuming
 *     { type: "ready", bytes }          — destinations are open, send what's missing
 *     { type: "ack", bytes }            — total bytes stored so far
 *     { type: "file-done", fileIndex }
 *     { type: "complete" }
 *     { type: "pause", paused }         — asks the sender to pause or continue
 *     { type: "error", message }
 *
 * Resuming: after a lost connection both sides set up new channels and run the
 * same handshake again. The receiver recognises the transferId, keeps what it
 * already stored and reports it with "have", and the sender skips those ranges.
 *
 * Every binary message is self-describing, so chunks may arrive in any order:
 *   [uint32 fileIndex][float64 offset][12-byte IV][AES-GCM ciphertext]
 */

import { exportKey, importKey, encryptChunk, decryptChunk, FRAME_OVERHEAD } from './crypto.js';

const HEADER_SIZE      = 12;
const CHUNK_SIZE       = 64 * 1024;
const BLOCK_SIZE       = 4 * 1024 * 1024;   // unit of file reads; chunks never cross a block
// Queued data can't be recalled, so queue only about QUEUE_SECONDS' worth: enough to
// keep the link busy, little enough that Pause and control messages act promptly.
const QUEUE_SECONDS    = 0.5;
const LANE_BUFFER_MIN  = 64 * 1024;
const LANE_BUFFER_MAX  = 1024 * 1024;
const MAX_UNACKED      = 64 * 1024 * 1024;  // bounds receiver memory if its disk is slow
const ACK_BYTES        = 1024 * 1024;
const ACK_INTERVAL_MS  = 200;
const FILES_PER_MSG    = 200;               // keeps the file list under the message size limit
const PICKER_MIN_SIZE  = 100 * 1024 * 1024;

// ── Sender ─────────────────────────────────────────────────────

/** The peer connection dropped; the transfer itself can still be resumed. */
export class ConnectionLostError extends Error {}

/**
 * Send files over the given channels. Resolves once the receiver has stored
 * everything. Lanes that open late join in; lanes that never open are ignored.
 * Rejects with a ConnectionLostError if calling again with new channels and the
 * same transferId and key can continue the transfer.
 *
 * opts:
 *   transferId, key         — identify the transfer; the same on every attempt
 *   maxMessageSize()        — largest message the connection accepts
 *   signal                  — AbortSignal; aborting rejects with signal.reason
 *   paused                  — start out paused (resuming a transfer that was paused)
 *   onStart(bytes, setPaused) — receiver is ready and already holds this many bytes;
 *                             setPaused(bool) pauses or continues from our side
 *   onPause(paused)         — the receiver paused or continued
 *   onFileStart(index)
 *   onFileComplete(index)
 *   onProgress(bytes)       — total bytes confirmed by the receiver
 */
export function sendFiles(files, channels, opts = {}) {
  const { transferId, key, maxMessageSize, signal, onPause, onStart, onFileStart, onFileComplete, onProgress } = opts;
  const ctrl = channels[0];

  return new Promise((resolve, reject) => {
    let finished = false;
    let acked = 0;
    let allocated = 0;
    let paused = !!opts.paused;
    let laneBuffer = 128 * 1024;
    let measuredFrom = null; // { bytes, time } — start of the current speed measurement
    let waiters = [];

    const wake = () => { const w = waiters; waiters = []; w.forEach((fn) => fn()); };
    const changed = () => new Promise((r) => waiters.push(r));
    const finish = (settle, value) => {
      if (finished) return;
      finished = true;
      wake();
      settle(value);
    };
    const fail = (err) => {
      if (!finished && !(err instanceof ConnectionLostError)) {
        // Not recoverable: tell the receiver so it doesn't wait for us to return.
        try { sendJson(ctrl, { type: 'error', message: `Sender: ${err.message}` }); } catch { /* channel gone */ }
      }
      finish(reject, err);
    };

    if (signal?.aborted) return fail(signal.reason);
    signal?.addEventListener('abort', () => fail(signal.reason));

    const have = new Map(); // file index → byte ranges the receiver already holds
    const nextChunk = chunkSource(files, have, () =>
      Math.min(CHUNK_SIZE, (maxMessageSize?.() || 64 * 1024) - HEADER_SIZE - FRAME_OVERHEAD), onFileStart);

    // Lanes pull from one shared source, so faster lanes naturally carry more.
    async function runLane(channel) {
      for (;;) {
        // Event-driven rather than polled: timers are throttled in background tabs.
        while (!finished
          && (paused || channel.bufferedAmount > laneBuffer || allocated - acked > MAX_UNACKED)) {
          channel.bufferedAmountLowThreshold = laneBuffer / 2;
          await changed();
        }
        if (finished) return;
        const chunk = nextChunk();
        if (!chunk) return;
        allocated += chunk.length;

        const block = await chunk.block;
        const plain = new Uint8Array(block, chunk.offset % BLOCK_SIZE, chunk.length);
        const message = await encryptChunk(key, makeHeader(chunk.fileIndex, chunk.offset), plain);
        if (finished) return;
        channel.send(message);
      }
    }

    function adaptLaneBuffer() {
      const now = performance.now();
      measuredFrom ??= { bytes: acked, time: now };
      const seconds = (now - measuredFrom.time) / 1000;
      if (seconds < 1) return;
      const perLane = (acked - measuredFrom.bytes) / seconds / channels.length;
      laneBuffer = Math.min(LANE_BUFFER_MAX, Math.max(LANE_BUFFER_MIN, perLane * QUEUE_SECONDS));
      measuredFrom = { bytes: acked, time: now };
    }

    // The sender owns the pause state and announces every change, so both sides
    // always end up agreeing even if they press the button at the same time.
    function setPaused(value) {
      if (finished) return;
      paused = value;
      measuredFrom = null;
      if (ctrl.readyState === 'open') sendJson(ctrl, { type: 'pause', paused });
      wake();
    }

    function startLanes() {
      for (const channel of channels) {
        channel.onbufferedamountlow = wake;
        const run = () => runLane(channel).catch(fail);
        if (channel.readyState === 'open') run();
        else channel.addEventListener('open', run, { once: true });
      }
    }

    for (const channel of channels) {
      channel.addEventListener('close', () => fail(new ConnectionLostError('Connection to receiver lost')));
    }

    ctrl.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'have') {
        for (const [fileIndex, ranges] of msg.files) {
          have.set(fileIndex, ranges);
          for (const [start, end] of ranges) allocated += end - start;
        }
      } else if (msg.type === 'ready') {
        acked = msg.bytes;
        onStart?.(acked, setPaused);
        setPaused(paused);
        startLanes();
      }
      else if (msg.type === 'ack') { acked = msg.bytes; adaptLaneBuffer(); onProgress?.(acked); wake(); }
      else if (msg.type === 'pause') { setPaused(msg.paused === true); onPause?.(paused); }
      else if (msg.type === 'file-done') onFileComplete?.(msg.fileIndex);
      else if (msg.type === 'complete') finish(resolve);
      else if (msg.type === 'error') fail(new Error(msg.message));
    };

    ctrl.addEventListener('open', async () => {
      try {
        const list = files.map((f) => ({ name: f.name, size: f.size }));
        for (let i = 0; i < list.length; i += FILES_PER_MSG) {
          sendJson(ctrl, { type: 'files', files: list.slice(i, i + FILES_PER_MSG) });
        }
        sendJson(ctrl, { type: 'start', transferId, key: await exportKey(key) });
      } catch (err) { fail(err); }
    }, { once: true });
  });
}

/** Returns a function handing out the chunks the receiver doesn't have yet, then null. */
function chunkSource(files, have, getChunkSize, onFileStart) {
  let fileIndex = 0;
  let offset = 0;
  let rangeIndex = 0;     // next range in have.get(fileIndex)
  let startedFile = -1;
  let blockStart = -1;
  let block = null;       // Promise<ArrayBuffer>, shared by every chunk in the block

  return () => {
    for (; fileIndex < files.length; fileIndex++, offset = 0, rangeIndex = 0, blockStart = -1) {
      const file = files[fileIndex];
      const ranges = have.get(fileIndex) || [];
      while (ranges[rangeIndex]?.[0] === offset) offset = ranges[rangeIndex++][1];
      if (offset >= file.size) continue;

      if (startedFile !== fileIndex) {
        startedFile = fileIndex;
        onFileStart?.(fileIndex);
      }
      const wantedBlock = offset - (offset % BLOCK_SIZE);
      if (wantedBlock !== blockStart) {
        blockStart = wantedBlock;
        block = file.slice(blockStart, blockStart + BLOCK_SIZE).arrayBuffer();
      }
      const gapEnd = ranges[rangeIndex]?.[0] ?? file.size;
      const length = Math.min(getChunkSize(), blockStart + BLOCK_SIZE - offset, gapEnd - offset);
      const chunk = { fileIndex, offset, length, block };
      offset += length;
      return chunk;
    }
    return null;
  };
}

// ── Receiver ───────────────────────────────────────────────────

/**
 * Receive files. The receiver outlives individual connections: call attach()
 * for every new set of channels, then addChannel(channel, isControl) for each,
 * synchronously from the `datachannel` event. Lost connections are the caller's
 * business; fail(err) gives up and discards what was received.
 *
 * opts:
 *   onStart(files, bytes)          — [{ name, size }], bytes already held (> 0 when resuming)
 *   onProgress(received, total)    — bytes across all files
 *   onComplete(fileCount, totalSize)
 *   onPause(paused)                — the sender's current pause state
 *   onError(err)
 */
export function createReceiver(opts = {}) {
  const { onStart, onProgress, onComplete, onPause, onError } = opts;

  let ctrl = null;
  let incoming = [];    // file list announced on the current control channel
  let transferId = null;
  let key = null;
  let sinksOpen = null; // Promise
  let failed = false;
  let completed = false;
  let files = [];       // { name, size, ranges, received, done, sink }
  let total = 0;
  let stored = 0;
  let filesDone = 0;
  let ackedBytes = 0;
  let ackedAt = 0;

  // Dropping messages while disconnected is fine: a resume resends the full state.
  const tell = (msg) => { if (ctrl?.readyState === 'open') sendJson(ctrl, msg); };

  function fail(err) {
    if (failed || completed) return;
    failed = true;
    for (const f of files) if (!f.done) f.sink?.abort();
    tell({ type: 'error', message: `Receiver: ${err.message}` });
    onError?.(err);
  }

  async function start(msg, announced, channel) {
    const isNew = msg.transferId !== transferId;
    if (isNew) {
      transferId = msg.transferId;
      files = announced;
      stored = filesDone = ackedBytes = 0;
      completed = false;
      total = files.reduce((sum, f) => sum + f.size, 0);
      sinksOpen = (async () => {
        key = await importKey(msg.key);
        for (const f of files) f.sink = await openSink(f);
      })();
    }
    await sinksOpen;
    if (failed || ctrl !== channel) return; // superseded by a newer connection

    // `ranges` includes chunks still being written, so nothing is ever sent twice.
    const held = files.flatMap((f, i) => (f.ranges.length ? [[i, f.ranges]] : []));
    for (let i = 0; i < held.length; i += FILES_PER_MSG) {
      tell({ type: 'have', files: held.slice(i, i + FILES_PER_MSG) });
    }
    if (!completed) onStart?.(files, stored);
    // The sender holds all data until this, so nothing can arrive before the sinks exist.
    tell({ type: 'ready', bytes: stored });

    files.forEach((f, i) => { if (f.done) tell({ type: 'file-done', fileIndex: i }); });
    if (completed) { tell({ type: 'complete' }); return; }
    for (let i = 0; i < files.length; i++) {
      if (files[i].size === 0) await completeFile(i);
    }
    if (files.length === 0) completeAll();
  }

  async function onChunk(message) {
    const header = new DataView(message, 0, HEADER_SIZE);
    const fileIndex = header.getUint32(0);
    const offset = header.getFloat64(4);
    const file = files[fileIndex];
    const end = offset + message.byteLength - HEADER_SIZE - FRAME_OVERHEAD;
    if (!file || !(offset >= 0) || end > file.size || !addRange(file.ranges, offset, end)) {
      throw new Error('Invalid chunk');
    }

    let data;
    try { data = await decryptChunk(key, message, HEADER_SIZE); }
    catch { throw new Error('Decryption failed'); }
    if (failed) return;

    await file.sink.write(offset, data);
    if (failed) return;
    file.received += data.byteLength;
    stored += data.byteLength;

    const now = performance.now();
    if (stored - ackedBytes >= ACK_BYTES || now - ackedAt >= ACK_INTERVAL_MS || stored === total) {
      ackedBytes = stored;
      ackedAt = now;
      tell({ type: 'ack', bytes: stored });
      onProgress?.(stored, total);
    }
    if (file.received === file.size) await completeFile(fileIndex);
  }

  async function completeFile(fileIndex) {
    const file = files[fileIndex];
    if (file.closing) return;
    file.closing = true;
    await file.sink.close();
    if (failed) return;
    file.done = true;
    tell({ type: 'file-done', fileIndex });
    if (++filesDone === files.length) completeAll();
  }

  function completeAll() {
    completed = true;
    tell({ type: 'complete' });
    onComplete?.(files.length, total);
  }

  function attach() {
    ctrl = null;
    incoming = [];
  }

  function addChannel(channel, isControl) {
    if (isControl) ctrl = channel;
    channel.onmessage = (e) => {
      if (failed) return;
      if (typeof e.data !== 'string') { onChunk(e.data).catch(fail); return; }
      if (channel !== ctrl) return;
      const msg = JSON.parse(e.data);
      if (msg.type === 'files') {
        for (const f of msg.files) {
          incoming.push({ name: f.name, size: f.size, ranges: [], received: 0, closing: false, done: false, sink: null });
        }
      } else if (msg.type === 'start') {
        start(msg, incoming, channel).catch(fail);
      } else if (msg.type === 'pause') {
        onPause?.(msg.paused === true);
      } else if (msg.type === 'error') {
        fail(new Error(msg.message));
      }
    };
  }

  /** Ask the sender to pause or continue. */
  const setPaused = (paused) => tell({ type: 'pause', paused });

  return { attach, addChannel, setPaused, fail };
}

/** Stream big files straight to disk when the browser allows it, else collect Blobs. */
async function openSink(file) {
  // The save dialog is only permitted shortly after a user click.
  if (file.size > PICKER_MIN_SIZE && window.showSaveFilePicker && navigator.userActivation?.isActive) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: file.name });
      const writer = await handle.createWritable();
      return {
        write: (position, data) => writer.write({ type: 'write', position, data }),
        close: () => writer.close(),
        abort: () => { writer.abort().catch(() => {}); },
      };
    } catch { /* dismissed or unavailable — use Blobs */ }
  }
  return blobSink(file);
}

/**
 * Turns each finished block into a Blob. The browser can move Blobs out to
 * disk, so a multi-GB file doesn't have to fit in this tab's memory.
 */
function blobSink(file) {
  let blobs = [];
  const pending = new Map(); // block index → { parts, bytes }

  return {
    write(offset, data) {
      const index = Math.floor(offset / BLOCK_SIZE);
      const blockSize = Math.min(BLOCK_SIZE, file.size - index * BLOCK_SIZE);
      const block = pending.get(index) || { parts: [], bytes: 0 };
      pending.set(index, block);
      block.parts.push({ offset, data });
      block.bytes += data.byteLength;
      if (block.bytes === blockSize) {
        block.parts.sort((a, b) => a.offset - b.offset);
        blobs[index] = new Blob(block.parts.map((p) => p.data));
        pending.delete(index);
      }
    },
    close() {
      triggerDownload(new Blob(blobs), file.name || 'download');
      blobs = [];
    },
    abort() {
      blobs = [];
      pending.clear();
    },
  };
}

// ── Helpers ───────────────────────────────────────────────────

function sendJson(channel, data) {
  channel.send(JSON.stringify(data));
}

/** Add [start, end) to a sorted list of merged ranges. Returns false if it overlaps one. */
function addRange(ranges, start, end) {
  let i = ranges.length;
  while (i > 0 && ranges[i - 1][0] >= start) i--;
  const prev = ranges[i - 1];
  const next = ranges[i];
  if ((prev && prev[1] > start) || (next && next[0] < end)) return false;
  const joinsPrev = prev?.[1] === start;
  const joinsNext = next?.[0] === end;
  if (joinsPrev && joinsNext) { prev[1] = next[1]; ranges.splice(i, 1); }
  else if (joinsPrev) prev[1] = end;
  else if (joinsNext) next[0] = start;
  else ranges.splice(i, 0, [start, end]);
  return true;
}

function makeHeader(fileIndex, offset) {
  const header = new Uint8Array(HEADER_SIZE);
  const view = new DataView(header.buffer);
  view.setUint32(0, fileIndex);
  view.setFloat64(4, offset);
  return header;
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  // Multi-GB blobs take a while to copy out; revoking early can cut the download short.
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 60_000);
}
