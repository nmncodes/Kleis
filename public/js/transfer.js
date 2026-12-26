/**
 * Chunked file transfer over RTCDataChannel.
 *
 * Protocol (all over the data channel):
 *
 *   Encryption key exchange (if encrypted):
 *     { type: "encryption-key", key: JWK }
 *
 *   Batch start (multi-file):
 *     { type: "batch-start", fileCount, encrypted }
 *
 *   Per file:
 *     { type: "file-meta", name, size, totalChunks, fileIndex, relativePath }
 *     Binary chunks: ArrayBuffer[] (optionally AES-256-GCM encrypted)
 *     { type: "file-end", fileIndex }
 *
 *   Batch end:
 *     { type: "batch-end" }
 */

import { generateKey, exportKey, importKey, encryptChunk, decryptChunk } from './crypto.js';

const DEFAULT_CHUNK_SIZE = 64 * 1024;      // 64 KB
const MIN_CHUNK_SIZE     = 16 * 1024;
const MAX_CHUNK_SIZE     = 240 * 1024;     // 240 KB — leave room for 28-byte AES-GCM overhead under 256 KB SCTP limit
const BUFFER_THRESHOLD   = 1024 * 1024;    // 1 MB

// ── Sender ─────────────────────────────────────────────────────

/**
 * Send multiple files over the data channel.
 *
 * opts:
 *   encryptionKey  — CryptoKey (optional; if omitted a fresh key is generated)
 *   onFileStart(index)
 *   onFileComplete(index)
 *   onProgress(bytesSent)       — total bytes sent so far across all files
 *   onError(err)
 */
export async function sendFiles(files, channel, opts = {}) {
  const {
    encryptionKey,
    onFileStart,
    onFileComplete,
    onProgress,
    onError,
  } = opts;

  let chunkSize = DEFAULT_CHUNK_SIZE;
  let cryptoKey = encryptionKey || null;

  try {
    // Key exchange
    if (!cryptoKey) cryptoKey = await generateKey();
    const jwk = await exportKey(cryptoKey);
    channel.send(JSON.stringify({ type: 'encryption-key', key: jwk }));

    // Batch start
    channel.send(JSON.stringify({
      type: 'batch-start',
      fileCount: files.length,
      encrypted: true,
    }));

    let totalBytesSent = 0;

    for (let fi = 0; fi < files.length; fi++) {
      const file = files[fi];
      const relativePath = file.webkitRelativePath || file.name;
      onFileStart?.(fi);

      await sendSingleFile(file, fi, relativePath, channel, {
        cryptoKey,
        getChunkSize: () => chunkSize,
        isBufferFull: () => (channel.bufferedAmount || 0) > BUFFER_THRESHOLD,
        adaptChunk: (bytes, ms) => {
          if (ms <= 0) return;
          const bps = (bytes / ms) * 1000;
          if (bps > 2_000_000) chunkSize = Math.min(chunkSize * 2, MAX_CHUNK_SIZE);
          else if (bps < 500_000) chunkSize = Math.max(Math.floor(chunkSize / 2), MIN_CHUNK_SIZE);
        },
        onProgress: (fileBytes) => {
          onProgress?.(totalBytesSent + fileBytes);
        },
      });

      totalBytesSent += file.size;
      onFileComplete?.(fi);
    }

    // Batch end
    channel.send(JSON.stringify({ type: 'batch-end' }));
  } catch (err) {
    onError?.(err);
    throw err;
  }
}

function sendSingleFile(file, fileIndex, relativePath, channel, opts) {
  const { cryptoKey, onProgress, getChunkSize, isBufferFull, adaptChunk } = opts;
  const size = file.size;

  return new Promise((resolve, reject) => {
    let offset = 0;
    let chunkIndex = 0;
    const startTime = performance.now();
    let lastAdaptTime = startTime;
    let lastAdaptBytes = 0;
    const totalChunks = Math.ceil(size / getChunkSize()) || 1;

    channel.send(JSON.stringify({
      type: 'file-meta', name: file.name, size, totalChunks, fileIndex, relativePath,
    }));

    if (size === 0) {
      channel.send(JSON.stringify({ type: 'file-end', fileIndex }));
      resolve();
      return;
    }

    const reader = new FileReader();

    reader.onload = async () => {
      const rawBytes = reader.result.byteLength;
      let chunk = reader.result;

      try {
        if (cryptoKey) chunk = await encryptChunk(cryptoKey, chunk);
        channel.send(chunk);
      } catch (err) {
        reject(err);
        return;
      }

      offset += rawBytes;
      chunkIndex++;
      onProgress?.(offset);

      // Adaptive chunk sizing
      const sinceAdapt = performance.now() - lastAdaptTime;
      if (sinceAdapt > 500) {
        adaptChunk(offset - lastAdaptBytes, sinceAdapt);
        lastAdaptTime = performance.now();
        lastAdaptBytes = offset;
      }

      if (offset < size) {
        scheduleNext();
      } else {
        channel.send(JSON.stringify({ type: 'file-end', fileIndex }));
        resolve();
      }
    };

    reader.onerror = () => reject(reader.error);

    function scheduleNext() {
      if (isBufferFull()) { setTimeout(scheduleNext, 50); return; }
      readNextChunk();
    }

    function readNextChunk() {
      const sz = getChunkSize();
      const end = Math.min(offset + sz, size);
      reader.readAsArrayBuffer(file.slice(offset, end));
    }

    readNextChunk();
  });
}

// ── Receiver ───────────────────────────────────────────────────

/**
 * Listen for incoming files on the data channel.
 * Uses File System Access API for large files (>100 MB) when available,
 * falls back to in-memory Blob buffering.
 *
 * opts:
 *   onKeyReceived()
 *   onBatchStart(count)
 *   onFileMeta({ name, size, fileIndex })
 *   onFileProgress(received, fileSize)
 *   onFileComplete(meta)
 *   onBatchComplete(fileCount, totalSize)
 *   onError(err)
 */
export function receiveFiles(channel, opts = {}) {
  const {
    onKeyReceived, onBatchStart, onFileMeta, onFileProgress,
    onFileComplete, onBatchComplete, onError,
  } = opts;

  let cryptoKey = null;
  let currentMeta = null;
  let chunks = [];
  let received = 0;
  let filesCompleted = 0;
  let totalBytesReceived = 0;
  let writer = null;
  const hasStreamAPI = typeof window.showSaveFilePicker === 'function';

  channel.onmessage = async (e) => {
    // JSON control messages
    if (typeof e.data === 'string') {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }

      if (msg.type === 'encryption-key') {
        cryptoKey = await importKey(msg.key);
        onKeyReceived?.();
        return;
      }

      if (msg.type === 'batch-start') {
        filesCompleted = 0;
        totalBytesReceived = 0;
        onBatchStart?.(msg.fileCount);
        return;
      }

      if (msg.type === 'file-meta') {
        currentMeta = msg;
        received = 0;
        chunks = [];
        writer = null;

        // For large files, try streaming to disk
        if (hasStreamAPI && msg.size > 100 * 1024 * 1024) {
          try {
            const handle = await window.showSaveFilePicker({ suggestedName: msg.name });
            writer = await handle.createWritable();
          } catch { writer = null; }
        }

        onFileMeta?.({ name: msg.name, size: msg.size, fileIndex: msg.fileIndex });
        return;
      }

      if (msg.type === 'file-end') {
        if (writer) {
          try { await writer.close(); } catch { /* */ }
          writer = null;
        } else {
          const blob = new Blob(chunks);
          triggerDownload(blob, currentMeta?.name || 'download');
          chunks = [];
        }
        filesCompleted++;
        totalBytesReceived += currentMeta?.size || 0;
        onFileComplete?.(currentMeta);
        currentMeta = null;
        return;
      }

      if (msg.type === 'batch-end') {
        onBatchComplete?.(filesCompleted, totalBytesReceived);
        return;
      }
      return;
    }

    // Binary chunk
    if (!currentMeta) return;
    let chunkData = e.data;

    if (cryptoKey) {
      try { chunkData = await decryptChunk(cryptoKey, chunkData); }
      catch { onError?.(new Error('Decryption failed')); return; }
    }

    received += chunkData.byteLength;

    if (writer) {
      try { await writer.write(chunkData); }
      catch (err) { onError?.(err); return; }
    } else {
      chunks.push(chunkData);
    }

    onFileProgress?.(received, currentMeta.size);
  };
}

// ── Helpers ───────────────────────────────────────────────────

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
}
