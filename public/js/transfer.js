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
 *     { type: "start", key: JWK }
 *   Receiver → sender
 *     { type: "ready" }                 — destinations are open, send data
 *     { type: "ack", bytes }            — total bytes stored so far
 *     { type: "file-done", fileIndex }
 *     { type: "complete" }
 *     { type: "error", message }
 *
 * Every binary message is self-describing, so chunks may arrive in any order:
 *   [uint32 fileIndex][float64 offset][12-byte IV][AES-GCM ciphertext]
 */

import { generateKey, exportKey, importKey, encryptChunk, decryptChunk, FRAME_OVERHEAD } from './crypto.js';

const HEADER_SIZE      = 12;
const CHUNK_SIZE       = 128 * 1024;
const BLOCK_SIZE       = 4 * 1024 * 1024;   // unit of file reads; chunks never cross a block
const LANE_BUFFER_HIGH = 1024 * 1024;       // stop feeding a lane above this…
const LANE_BUFFER_LOW  = 256 * 1024;        // …and resume below this
const MAX_UNACKED      = 64 * 1024 * 1024;  // bounds receiver memory if its disk is slow
const ACK_BYTES        = 1024 * 1024;
const ACK_INTERVAL_MS  = 200;
const FILES_PER_MSG    = 200;               // keeps the file list under the message size limit
const PICKER_MIN_SIZE  = 100 * 1024 * 1024;

// ── Sender ─────────────────────────────────────────────────────

/**
 * Send files over the given channels. Resolves once the receiver has stored
 * everything. Lanes that open late join in; lanes that never open are ignored.
 *
 * opts:
 *   maxMessageSize()        — largest message the connection accepts
 *   signal                  — AbortSignal; aborting rejects with signal.reason
 *   onStart()               — receiver is ready, data starts flowing
 *   onFileStart(index)
 *   onFileComplete(index)
 *   onProgress(bytes)       — total bytes confirmed by the receiver
 */
export function sendFiles(files, channels, opts = {}) {
  const { maxMessageSize, signal, onStart, onFileStart, onFileComplete, onProgress } = opts;
  const ctrl = channels[0];

  return new Promise((resolve, reject) => {
    let finished = false;
    let acked = 0;
    let allocated = 0;
    let waiters = [];

    const wake = () => { const w = waiters; waiters = []; w.forEach((fn) => fn()); };
    const changed = () => new Promise((r) => waiters.push(r));
    const finish = (settle, value) => {
      if (finished) return;
      finished = true;
      wake();
      settle(value);
    };
    const fail = (err) => finish(reject, err);

    if (signal?.aborted) return fail(signal.reason);
    signal?.addEventListener('abort', () => fail(signal.reason));

    let key;
    const nextChunk = chunkSource(files, () =>
      Math.min(CHUNK_SIZE, (maxMessageSize?.() || 64 * 1024) - HEADER_SIZE - FRAME_OVERHEAD), onFileStart);

    // Lanes pull from one shared source, so faster lanes naturally carry more.
    async function runLane(channel) {
      for (;;) {
        // Event-driven rather than polled: timers are throttled in background tabs.
        while (!finished
          && (channel.bufferedAmount > LANE_BUFFER_HIGH || allocated - acked > MAX_UNACKED)) {
          await changed();
        }
        if (finished) return;
        const chunk = nextChunk();
        if (!chunk) return;
        allocated += chunk.length;

        const block = await chunk.block;
        const plain = new Uint8Array(block, chunk.blockOffset, chunk.length);
        const message = await encryptChunk(key, makeHeader(chunk.fileIndex, chunk.offset), plain);
        if (finished) return;
        channel.send(message);
      }
    }

    function startLanes() {
      for (const channel of channels) {
        channel.bufferedAmountLowThreshold = LANE_BUFFER_LOW;
        channel.onbufferedamountlow = wake;
        const run = () => runLane(channel).catch(fail);
        if (channel.readyState === 'open') run();
        else channel.addEventListener('open', run, { once: true });
      }
    }

    for (const channel of channels) {
      channel.addEventListener('close', () => fail(new Error('Connection to receiver lost')));
    }

    ctrl.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'ready') { onStart?.(); startLanes(); }
      else if (msg.type === 'ack') { acked = msg.bytes; onProgress?.(acked); wake(); }
      else if (msg.type === 'file-done') onFileComplete?.(msg.fileIndex);
      else if (msg.type === 'complete') finish(resolve);
      else if (msg.type === 'error') fail(new Error(msg.message));
    };

    ctrl.addEventListener('open', async () => {
      try {
        key = await generateKey();
        const list = files.map((f) => ({ name: f.name, size: f.size }));
        for (let i = 0; i < list.length; i += FILES_PER_MSG) {
          sendJson(ctrl, { type: 'files', files: list.slice(i, i + FILES_PER_MSG) });
        }
        sendJson(ctrl, { type: 'start', key: await exportKey(key) });
      } catch (err) { fail(err); }
    }, { once: true });
  });
}

/** Returns a function handing out consecutive chunks across all files, then null. */
function chunkSource(files, getChunkSize, onFileStart) {
  let fileIndex = 0;
  let offset = 0;
  let block = null; // Promise<ArrayBuffer>, shared by every chunk in the block

  return () => {
    while (fileIndex < files.length && offset >= files[fileIndex].size) {
      fileIndex++;
      offset = 0;
    }
    if (fileIndex >= files.length) return null;

    const file = files[fileIndex];
    if (offset === 0) onFileStart?.(fileIndex);
    const blockOffset = offset % BLOCK_SIZE;
    if (blockOffset === 0) block = file.slice(offset, offset + BLOCK_SIZE).arrayBuffer();

    const length = Math.min(getChunkSize(), BLOCK_SIZE - blockOffset, file.size - offset);
    const chunk = { fileIndex, offset, length, block, blockOffset };
    offset += length;
    return chunk;
  };
}

// ── Receiver ───────────────────────────────────────────────────

/**
 * Receive files. Returns { addChannel(channel, isControl), fail(err) };
 * addChannel must be called synchronously from the `datachannel` event.
 *
 * opts:
 *   onStart(files)                 — [{ name, size }]
 *   onProgress(received, total)    — bytes across all files
 *   onComplete(fileCount, totalSize)
 *   onError(err)
 */
export function createReceiver(opts = {}) {
  const { onStart, onProgress, onComplete, onError } = opts;

  let ctrl = null;
  let key = null;
  let finished = false;
  let files = [];   // { name, size, received, sink }
  let total = 0;
  let stored = 0;
  let filesDone = 0;
  let ackedBytes = 0;
  let ackedAt = 0;

  function fail(err) {
    if (finished) return;
    finished = true;
    for (const f of files) f.sink?.abort();
    try { sendJson(ctrl, { type: 'error', message: `Receiver: ${err.message}` }); } catch { /* channel gone */ }
    onError?.(err);
  }

  async function start(jwk) {
    key = await importKey(jwk);
    total = files.reduce((sum, f) => sum + f.size, 0);
    for (const f of files) f.sink = await openSink(f);
    if (finished) return;
    onStart?.(files);
    // The sender holds all data until this, so nothing can arrive before the sinks exist.
    sendJson(ctrl, { type: 'ready' });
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

    let data;
    try { data = await decryptChunk(key, message, HEADER_SIZE); }
    catch { throw new Error('Decryption failed'); }
    if (finished) return;
    if (!file || !(offset >= 0) || offset + data.byteLength > file.size) throw new Error('Invalid chunk');

    await file.sink.write(offset, data);
    if (finished) return;
    file.received += data.byteLength;
    stored += data.byteLength;

    const now = performance.now();
    if (stored - ackedBytes >= ACK_BYTES || now - ackedAt >= ACK_INTERVAL_MS || stored === total) {
      ackedBytes = stored;
      ackedAt = now;
      sendJson(ctrl, { type: 'ack', bytes: stored });
      onProgress?.(stored, total);
    }
    if (file.received === file.size) await completeFile(fileIndex);
  }

  async function completeFile(fileIndex) {
    await files[fileIndex].sink.close();
    if (finished) return;
    sendJson(ctrl, { type: 'file-done', fileIndex });
    if (++filesDone === files.length) completeAll();
  }

  function completeAll() {
    finished = true;
    sendJson(ctrl, { type: 'complete' });
    onComplete?.(files.length, total);
  }

  function addChannel(channel, isControl) {
    if (isControl) ctrl = channel;
    channel.addEventListener('close', () => fail(new Error('Connection to sender lost')));
    channel.onmessage = (e) => {
      if (finished) return;
      if (typeof e.data !== 'string') { onChunk(e.data).catch(fail); return; }
      const msg = JSON.parse(e.data);
      if (msg.type === 'files') {
        for (const f of msg.files) files.push({ name: f.name, size: f.size, received: 0, sink: null });
      } else if (msg.type === 'start') {
        start(msg.key).catch(fail);
      }
    };
  }

  return { addChannel, fail };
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
