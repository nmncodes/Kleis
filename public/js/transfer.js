/**
 * Chunked file transfer over RTCDataChannel.
 *
 * Protocol (all over the data channel):
 *   1. Sender sends JSON header:   { type: "file-meta", name, size, totalChunks }
 *   2. Sender sends binary chunks:  ArrayBuffer[]
 *   3. Sender sends JSON trailer:  { type: "file-end" }
 *
 * The receiver reassembles chunks, tracks progress, and triggers download.
 */

// ── Sender ─────────────────────────────────────────────────────

/**
 * @param {File}            file
 * @param {RTCDataChannel}  channel
 * @param {function(pct, speed, eta)}  onProgress
 * @param {function}        onDone
 * @param {function(err)}   onError
 * @param {function():number} getChunkSize   – from RTCConnection
 * @param {function():boolean} isBufferFull  – from RTCConnection
 * @param {function(bytes, ms)} adaptChunk   – from RTCConnection
 */
export function sendFile(file, channel, { onProgress, onDone, onError, getChunkSize, isBufferFull, adaptChunk }) {
  const size = file.size;
  let offset = 0;
  let chunkIndex = 0;
  const startTime = performance.now();
  let lastAdaptTime = startTime;
  let lastAdaptBytes = 0;

  const totalChunks = Math.ceil(size / getChunkSize());

  // Send metadata header
  channel.send(JSON.stringify({
    type: 'file-meta',
    name: file.name,
    size,
    totalChunks,
  }));

  const reader = new FileReader();

  reader.onload = () => {
    const chunk = reader.result;
    try {
      channel.send(chunk);
    } catch (err) {
      onError(err);
      return;
    }

    offset += chunk.byteLength;
    chunkIndex++;

    // Progress
    const elapsed = performance.now() - startTime;
    const pct = Math.min(100, (offset / size) * 100);
    const speedBps = elapsed > 0 ? (offset / elapsed) * 1000 : 0;
    const remaining = size - offset;
    const etaSec = speedBps > 0 ? remaining / speedBps : 0;
    onProgress(pct, speedBps, etaSec);

    // Adaptive chunk sizing (re-evaluate every 500ms)
    const sinceAdapt = performance.now() - lastAdaptTime;
    if (sinceAdapt > 500) {
      adaptChunk(offset - lastAdaptBytes, sinceAdapt);
      lastAdaptTime = performance.now();
      lastAdaptBytes = offset;
    }

    if (offset < size) {
      scheduleNext();
    } else {
      channel.send(JSON.stringify({ type: 'file-end' }));
      onDone({ chunks: chunkIndex, durationMs: Math.round(elapsed), speedBps: Math.round(speedBps) });
    }
  };

  reader.onerror = () => onError(reader.error);

  function scheduleNext() {
    // Back-pressure: wait if buffer is full
    if (isBufferFull()) {
      setTimeout(scheduleNext, 50);
      return;
    }
    readNextChunk();
  }

  function readNextChunk() {
    const chunkSz = getChunkSize();
    const end = Math.min(offset + chunkSz, size);
    const slice = file.slice(offset, end);
    reader.readAsArrayBuffer(slice);
  }

  // Kick off
  readNextChunk();
}

// ── Receiver ───────────────────────────────────────────────────

/**
 * Listen for incoming file on the data channel.
 *
 * @param {RTCDataChannel}  channel
 * @param {function({ name, size })}      onMeta
 * @param {function(pct, speed, eta)}     onProgress
 * @param {function(blob, name)}          onComplete
 * @param {function(err)}                 onError
 */
export function receiveFile(channel, { onMeta, onProgress, onComplete, onError }) {
  let meta = null;
  const chunks = [];
  let received = 0;
  let startTime = 0;

  channel.onmessage = (e) => {
    // JSON control messages
    if (typeof e.data === 'string') {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }

      if (msg.type === 'file-meta') {
        meta = msg;
        received = 0;
        chunks.length = 0;
        startTime = performance.now();
        onMeta({ name: meta.name, size: meta.size });
        return;
      }

      if (msg.type === 'file-end') {
        const blob = new Blob(chunks);
        // Auto-download
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = meta?.name || 'download';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);

        onComplete(blob, meta?.name);
        return;
      }
      return;
    }

    // Binary chunk
    if (!meta) return;
    chunks.push(e.data);
    received += e.data.byteLength;

    const elapsed = performance.now() - startTime;
    const pct = Math.min(100, (received / meta.size) * 100);
    const speedBps = elapsed > 0 ? (received / elapsed) * 1000 : 0;
    const remaining = meta.size - received;
    const etaSec = speedBps > 0 ? remaining / speedBps : 0;
    onProgress(pct, speedBps, etaSec);
  };
}
