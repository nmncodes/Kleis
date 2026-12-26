/**
 * DeskDrop — main application.
 * Wires signaling, WebRTC, file transfer, and UI together.
 */

import { RTCConnection } from './rtc.js';
import { sendFile, receiveFile } from './transfer.js';
import { showView, updateProgress, setTransferInfo, resetProgress, formatSize } from './ui.js';
import { drawQR } from './qr.js';

// ── State ──────────────────────────────────────────────────────
let ws = null;
let rtc = null;
let role = null;        // 'sender' | 'receiver'
let roomCode = null;
let dataChannel = null;

// ── Signaling wrapper ──────────────────────────────────────────
function createSignaler() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${proto}://${location.host}/ws`);
  const handlers = {};

  socket.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    const fn = handlers[msg.type];
    if (fn) fn(msg);
  };

  socket.onerror = () => showError('WebSocket connection failed');
  socket.onclose = () => {};

  return {
    send: (msg) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
    },
    on: (type, cb) => { handlers[type] = cb; },
    close: () => socket.close(),
    ready: () => new Promise((res, rej) => {
      if (socket.readyState === WebSocket.OPEN) return res();
      socket.onopen = res;
      socket.onerror = rej;
    }),
  };
}

// ── View: pick mode ────────────────────────────────────────────
document.getElementById('btn-send').onclick = startSend;
document.getElementById('btn-receive').onclick = startReceive;

document.getElementById('btn-cancel-send').onclick = reset;
document.getElementById('btn-cancel-receive').onclick = reset;
document.getElementById('btn-again').onclick = reset;
document.getElementById('btn-retry').onclick = reset;

// ── SEND flow ──────────────────────────────────────────────────
async function startSend() {
  role = 'sender';
  ws = createSignaler();
  await ws.ready();

  ws.on('room-created', (msg) => {
    roomCode = msg.code;
    document.getElementById('room-code').textContent = roomCode;
    showView('view-send-wait');

    // Draw QR code for the room URL
    const url = `${location.origin}?join=${roomCode}`;
    drawQR(document.getElementById('qr-canvas'), url);
  });

  ws.on('peer-joined', () => {
    // Peer arrived → set up WebRTC and show file picker
    rtc = new RTCConnection(
      ws,
      true,     // isSender
      (ch) => { dataChannel = ch; },
      () => showError('Peer disconnected'),
    );
    rtc.initiateOffer();
    showView('view-send-file');
  });

  ws.on('peer-left', () => showError('Peer disconnected'));
  ws.on('room-expired', () => showError('Room expired'));
  ws.on('error', (msg) => showError(msg.message));

  ws.send({ type: 'create' });
}

// ── File picker + drag-and-drop ────────────────────────────────
const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');

document.getElementById('btn-pick-file').onclick = () => fileInput.click();

fileInput.onchange = () => {
  if (fileInput.files[0]) handleFile(fileInput.files[0]);
};

dropZone.ondragover = (e) => { e.preventDefault(); dropZone.classList.add('over'); };
dropZone.ondragleave = () => dropZone.classList.remove('over');
dropZone.ondrop = (e) => {
  e.preventDefault();
  dropZone.classList.remove('over');
  if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
};

function handleFile(file) {
  if (!dataChannel || dataChannel.readyState !== 'open') {
    // Channel not ready yet — wait for it
    const wait = setInterval(() => {
      if (dataChannel?.readyState === 'open') {
        clearInterval(wait);
        doSend(file);
      }
    }, 100);
    setTimeout(() => clearInterval(wait), 10_000); // give up after 10s
    return;
  }
  doSend(file);
}

function doSend(file) {
  setTransferInfo(file.name, file.size);
  resetProgress();
  showView('view-transfer');

  // Notify signaling server for logging
  ws.send({ type: 'transfer-start', fileName: file.name, fileSize: file.size });

  sendFile(file, dataChannel, {
    onProgress: updateProgress,
    onDone: (stats) => {
      ws.send({ type: 'transfer-complete', ...stats });
      showDone(`Sent ${file.name} (${formatSize(file.size)})`);
    },
    onError: (err) => {
      ws.send({ type: 'transfer-failed', reason: err?.message || 'unknown' });
      showError(`Transfer failed: ${err?.message || 'unknown error'}`);
    },
    getChunkSize:  () => rtc.getChunkSize(),
    isBufferFull:  () => rtc.isBufferFull(),
    adaptChunk:    (b, ms) => rtc.adaptChunkSize(b, ms),
  });
}

// ── RECEIVE flow ───────────────────────────────────────────────
async function startReceive() {
  role = 'receiver';
  showView('view-receive');

  // Check URL for ?join= param (from QR scan)
  const params = new URLSearchParams(location.search);
  const joinCode = params.get('join');
  if (joinCode) {
    document.getElementById('code-input').value = joinCode;
    // Clear the URL param
    history.replaceState(null, '', location.pathname);
  }
}

document.getElementById('btn-join').onclick = async () => {
  const code = document.getElementById('code-input').value.trim().toUpperCase();
  if (code.length < 4) return;

  ws = createSignaler();
  await ws.ready();

  ws.on('room-joined', (msg) => {
    roomCode = msg.code;
    document.getElementById('joined-code').textContent = roomCode;
    showView('view-receive-wait');

    // Set up WebRTC — receiver waits for data channel
    rtc = new RTCConnection(
      ws,
      false,     // isReceiver
      (ch) => {
        dataChannel = ch;
        // Start listening for file data
        receiveFile(ch, {
          onMeta: ({ name, size }) => {
            setTransferInfo(name, size);
            resetProgress();
            showView('view-transfer');
          },
          onProgress: updateProgress,
          onComplete: (blob, name) => {
            showDone(`Received ${name} (${formatSize(blob.size)})`);
          },
          onError: (err) => showError(`Receive error: ${err?.message || 'unknown'}`),
        });
      },
      () => showError('Peer disconnected'),
    );
  });

  ws.on('peer-left', () => showError('Peer disconnected'));
  ws.on('room-expired', () => showError('Room expired'));
  ws.on('error', (msg) => showError(msg.message));

  ws.send({ type: 'join', code });
};

// Enter key on code input
document.getElementById('code-input').onkeydown = (e) => {
  if (e.key === 'Enter') document.getElementById('btn-join').click();
};

// ── Helpers ────────────────────────────────────────────────────
function showDone(message) {
  document.getElementById('done-message').textContent = message;
  showView('view-done');
}

function showError(message) {
  document.getElementById('error-message').textContent = message;
  showView('view-error');
}

function reset() {
  rtc?.close();
  ws?.close();
  ws = null;
  rtc = null;
  dataChannel = null;
  role = null;
  roomCode = null;
  fileInput.value = '';
  document.getElementById('code-input').value = '';
  showView('view-pick');
  // Clear URL params
  history.replaceState(null, '', location.pathname);
}

// ── Auto-join from QR link ─────────────────────────────────────
const autoJoin = new URLSearchParams(location.search).get('join');
if (autoJoin) {
  startReceive();
}
