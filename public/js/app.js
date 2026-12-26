import { RTCConnection } from './rtc.js';
import { sendFiles, receiveFiles } from './transfer.js';
import { generateKey, exportKey, importKey } from './crypto.js';
import { generateQR } from './qr.js';
import {
  showView, updateProgress, resetProgress,
  setTransferInfo, setSpeedInfo, setStatusText,
  showFileList, updateFileStatus, hideFileList,
  showEncryptionBadge, formatSize, formatSpeed, formatDuration,
} from './ui.js';

/* ── State ────────────────────────────────────────────────── */
let ws = null;
let rtc = null;
let roomCode = null;
let role = null;          // 'sender' | 'receiver'
let selectedFiles = null; // FileList
let encryptionKey = null; // CryptoKey (sender generates, receiver imports)
let transferStart = 0;
let totalBytes = 0;

/* ── WebSocket ────────────────────────────────────────────── */
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => console.log('[ws] connected');
  ws.onclose = () => {
    console.log('[ws] disconnected');
    // If we have a room, attempt resume after 2s
    if (roomCode && role) {
      setStatusText('Connection lost — reconnecting…');
      setTimeout(() => reconnect(), 2000);
    }
  };
  ws.onerror = (e) => console.error('[ws] error', e);
  ws.onmessage = (e) => handleSignal(JSON.parse(e.data));
}

function reconnect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    console.log('[ws] reconnected, sending resume');
    wsSend({ type: 'resume', code: roomCode });
  };
  ws.onclose = () => {
    console.log('[ws] reconnect failed');
    setStatusText('Reconnect failed');
    showView('error');
    document.getElementById('error-message').textContent =
      'Lost connection and could not resume. Please start a new transfer.';
  };
  ws.onerror = () => {};
  ws.onmessage = (e) => handleSignal(JSON.parse(e.data));
}

function wsSend(data) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(data));
}

/* ── Signal handler ───────────────────────────────────────── */
async function handleSignal(msg) {
  switch (msg.type) {

    case 'room-created':
      roomCode = msg.code;
      document.getElementById('room-code').textContent = msg.code;
      document.getElementById('room-link').textContent =
        `${location.origin}#${msg.code}`;
      generateQR(`${location.origin}#${msg.code}`, document.getElementById('qr'));
      if (msg.hasPassword) {
        document.getElementById('password-badge').style.display = 'inline-block';
      }
      showView('send-wait');
      break;

    case 'room-joined':
      roomCode = msg.code;
      if (msg.resuming) {
        setStatusText('Resumed — waiting for peer to restart…');
      } else {
        setStatusText('Connected — waiting for files…');
      }
      showView('receive-wait');
      break;

    case 'peer-joined':
      setStatusText('Peer connected');
      showView('send-file');
      break;

    case 'peer-left':
      if (msg.resumable) {
        setStatusText('Peer disconnected — waiting for reconnect…');
      } else {
        showView('error');
        document.getElementById('error-message').textContent = 'Peer disconnected.';
      }
      break;

    case 'peer-resumed':
      setStatusText('Peer reconnected — restarting transfer…');
      // Re-establish WebRTC
      if (role === 'sender' && selectedFiles) {
        await setupRTCAndSend();
      }
      break;

    case 'room-expired':
      showView('error');
      document.getElementById('error-message').textContent = 'Room expired.';
      break;

    case 'offer':
      if (!rtc) rtc = new RTCConnection();
      rtc.onIceCandidate = (c) => wsSend({ type: 'ice-candidate', candidate: c });
      rtc.onChannel = (ch) => handleReceiverChannel(ch);
      await rtc.acceptOffer(msg.sdp);
      wsSend({ type: 'answer', sdp: rtc.localDescription });
      break;

    case 'answer':
      if (rtc) await rtc.acceptAnswer(msg.sdp);
      break;

    case 'ice-candidate':
      if (rtc) await rtc.addIceCandidate(msg.candidate);
      break;

    case 'error':
      console.error('[server]', msg.message);
      // Show error for password / room not found
      if (msg.message.includes('Password') || msg.message.includes('Wrong password')) {
        const errEl = document.getElementById('join-error');
        if (errEl) { errEl.textContent = msg.message; errEl.style.display = 'block'; }
      } else if (msg.message.includes('Room not found')) {
        const errEl = document.getElementById('join-error');
        if (errEl) { errEl.textContent = 'Room not found'; errEl.style.display = 'block'; }
      } else {
        showView('error');
        document.getElementById('error-message').textContent = msg.message;
      }
      break;
  }
}

/* ── Sender flow ──────────────────────────────────────────── */
async function setupRTCAndSend() {
  rtc = new RTCConnection();
  rtc.onIceCandidate = (c) => wsSend({ type: 'ice-candidate', candidate: c });

  const channel = rtc.createChannel('file-transfer');
  const offer = await rtc.createOffer();
  wsSend({ type: 'offer', sdp: offer });

  channel.onopen = async () => {
    showView('transfer');
    resetProgress();
    showEncryptionBadge(true);

    // Generate encryption key
    encryptionKey = await generateKey();

    // Build file info
    const files = Array.from(selectedFiles);
    totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    setTransferInfo(`Sending ${files.length} file${files.length > 1 ? 's' : ''} · ${formatSize(totalBytes)}`);
    showFileList(files);

    // Notify server
    transferStart = Date.now();
    wsSend({
      type: 'transfer-start',
      fileName: files.length === 1 ? files[0].name : `${files.length} files`,
      fileSize: totalBytes,
      fileCount: files.length,
    });

    try {
      await sendFiles(files, channel, {
        encryptionKey,
        onFileStart: (idx) => updateFileStatus(idx, 'sending'),
        onFileComplete: (idx) => updateFileStatus(idx, 'done'),
        onProgress: (sent) => {
          const pct = Math.round((sent / totalBytes) * 100);
          updateProgress(pct);
          const elapsed = Date.now() - transferStart;
          if (elapsed > 500) setSpeedInfo(formatSpeed((sent / elapsed) * 1000));
        },
      });

      const durationMs = Date.now() - transferStart;
      wsSend({
        type: 'transfer-complete',
        chunks: 0,
        durationMs,
        speedBps: Math.round((totalBytes / durationMs) * 1000),
        fileCount: files.length,
        totalBytes,
      });

      showView('done');
      document.getElementById('done-message').textContent =
        `Sent ${files.length} file${files.length > 1 ? 's' : ''} (${formatSize(totalBytes)}) in ${formatDuration(durationMs)}`;
    } catch (err) {
      console.error('[send]', err);
      wsSend({ type: 'transfer-failed', reason: err.message });
      showView('error');
      document.getElementById('error-message').textContent = `Transfer failed: ${err.message}`;
    }
  };
}

/* ── Receiver flow ────────────────────────────────────────── */
function handleReceiverChannel(channel) {
  channel.onopen = () => {
    showView('transfer');
    resetProgress();
    showEncryptionBadge(true);
    setTransferInfo('Receiving files…');
  };

  receiveFiles(channel, {
    onKeyReceived: () => setStatusText('Encryption key received'),
    onBatchStart: (count) => {
      setTransferInfo(`Receiving ${count} file${count > 1 ? 's' : ''}…`);
      transferStart = Date.now();
    },
    onFileMeta: (meta) => {
      const fileList = [];
      // We only know about files as they come
      fileList.push({ name: meta.name, size: meta.size });
      setTransferInfo(`Receiving: ${meta.name} (${formatSize(meta.size)})`);
    },
    onFileProgress: (received, fileSize) => {
      const pct = Math.round((received / fileSize) * 100);
      updateProgress(pct);
      const elapsed = Date.now() - transferStart;
      if (elapsed > 500) setSpeedInfo(formatSpeed((received / elapsed) * 1000));
    },
    onFileComplete: (meta) => {
      console.log(`[recv] file complete: ${meta.name}`);
    },
    onBatchComplete: (fileCount, totalSize) => {
      const durationMs = Date.now() - transferStart;
      showView('done');
      document.getElementById('done-message').textContent =
        `Received ${fileCount} file${fileCount > 1 ? 's' : ''} (${formatSize(totalSize)}) in ${formatDuration(durationMs)}`;
    },
    onError: (err) => {
      console.error('[recv]', err);
      showView('error');
      document.getElementById('error-message').textContent = `Receive failed: ${err}`;
    },
  });
}

/* ── UI event wiring ──────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', () => {
  connect();

  // Check URL hash for room code
  const hash = location.hash.slice(1);
  if (hash) {
    document.getElementById('join-code').value = hash;
  }

  // Send button
  document.getElementById('btn-send')?.addEventListener('click', () => {
    const password = document.getElementById('create-password')?.value || '';
    wsSend({ type: 'create', password: password || undefined });
    role = 'sender';
  });

  // Join button
  document.getElementById('btn-join')?.addEventListener('click', () => {
    const code = document.getElementById('join-code')?.value?.trim();
    if (!code) return;
    // Hide previous errors
    const errEl = document.getElementById('join-error');
    if (errEl) errEl.style.display = 'none';

    const password = document.getElementById('join-password')?.value || '';
    wsSend({ type: 'join', code, password: password || undefined });
    role = 'receiver';
  });

  // File picker (multi-file)
  document.getElementById('file-input')?.addEventListener('change', async (e) => {
    selectedFiles = e.target.files;
    if (!selectedFiles?.length) return;
    await setupRTCAndSend();
  });

  // Folder picker
  document.getElementById('btn-folder')?.addEventListener('click', () => {
    const input = document.getElementById('folder-input');
    if (input) input.click();
  });
  document.getElementById('folder-input')?.addEventListener('change', async (e) => {
    selectedFiles = e.target.files;
    if (!selectedFiles?.length) return;
    await setupRTCAndSend();
  });

  // Pick file button
  document.getElementById('btn-pick-file')?.addEventListener('click', () => {
    document.getElementById('file-input')?.click();
  });

  // New transfer
  document.getElementById('btn-new')?.addEventListener('click', () => {
    roomCode = null;
    role = null;
    selectedFiles = null;
    encryptionKey = null;
    rtc?.close();
    rtc = null;
    resetProgress();
    hideFileList();
    showView('pick');
    location.hash = '';
  });
});
