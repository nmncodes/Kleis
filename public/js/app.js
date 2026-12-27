import { RTCConnection } from './rtc.js';
import { sendFiles, createReceiver } from './transfer.js';
import { generateQR } from './qr.js';
import {
  showView, updateProgress, resetProgress,
  setTransferInfo, setSpeedInfo, setStatusText,
  showFileList, updateFileStatus, hideFileList,
  showEncryptionBadge, formatSize, formatSpeed, formatDuration,
} from './ui.js';

/** Parallel connections per transfer — see transfer.js for why this is faster. */
const CONNECTIONS = 8;
const KEEP_ALIVE_MS = 60_000;

/* ── State ────────────────────────────────────────────────── */
let ws = null;
let session = null;       // { id, conns, abort, receiver } — one transfer attempt
let roomCode = null;
let role = null;          // 'sender' | 'receiver'
let selectedFiles = null; // FileList
let transferStart = 0;
let keepAlive = null;
// Files flow directly between browsers, so once a transfer is 'active' (or 'done')
// trouble with the signaling server must not interrupt it.
let phase = 'idle';       // 'idle' | 'active' | 'done'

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
    if (phase !== 'idle') return;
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
      if (phase !== 'idle') break;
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
      if (phase !== 'idle') break; // only signaling dropped; the transfer is unaffected
      setStatusText('Peer reconnected — restarting transfer…');
      // Re-establish WebRTC
      if (role === 'sender' && selectedFiles) {
        await setupRTCAndSend();
      }
      break;

    case 'room-expired':
      if (phase !== 'idle') break;
      showView('error');
      document.getElementById('error-message').textContent = 'Room expired.';
      break;

    case 'offer':
      await handleOffer(msg);
      break;

    case 'answer':
      await connectionFor(msg)?.acceptAnswer(msg.sdp);
      break;

    case 'ice-candidate':
      await connectionFor(msg)?.addIceCandidate(msg.candidate);
      break;

    case 'error':
      console.error('[server]', msg.message);
      if (phase !== 'idle') break;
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

/* ── Peer connections ─────────────────────────────────────── */
function openSession(id) {
  closeSession();
  session = { id, conns: [], abort: new AbortController(), receiver: null };
  return session;
}

function closeSession() {
  session?.conns.forEach((c) => c.close());
  session = null;
}

function addConnection(s, index) {
  const conn = new RTCConnection();
  conn.onIceCandidate = (candidate) =>
    wsSend({ type: 'ice-candidate', candidate, session: s.id, conn: index });
  s.conns[index] = conn;
  return conn;
}

/** The connection a signaling message belongs to; undefined if it's from an old session. */
function connectionFor(msg) {
  return msg.session === session?.id ? session.conns[msg.conn] : undefined;
}

function startTransfer() {
  phase = 'active';
  transferStart = Date.now();
  clearInterval(keepAlive);
  keepAlive = setInterval(() => wsSend({ type: 'ping' }), KEEP_ALIVE_MS);
}

function endTransfer(nextPhase) {
  phase = nextPhase;
  clearInterval(keepAlive);
}

function showTransferProgress(bytes, total) {
  updateProgress(total ? Math.floor((bytes / total) * 100) : 100);
  const elapsed = Date.now() - transferStart;
  if (elapsed > 500) setSpeedInfo(formatSpeed((bytes / elapsed) * 1000));
}

/* ── Sender flow ──────────────────────────────────────────── */
async function setupRTCAndSend() {
  const s = openSession(Math.random().toString(36).slice(2));
  const files = Array.from(selectedFiles);
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const label = `${files.length} file${files.length > 1 ? 's' : ''}`;

  const channels = [];
  for (let i = 0; i < CONNECTIONS; i++) {
    const conn = addConnection(s, i);
    const channel = conn.createChannel('file-transfer');
    channels.push(channel);
    conn.onFailed = () => {
      // Extra connections that never came up are fine; the rest carry the load.
      if (i === 0 || channel.readyState === 'open') {
        s.abort.abort(new Error('Could not keep a direct connection to the receiver'));
      }
    };
  }

  channels[0].addEventListener('open', () => {
    showView('transfer');
    resetProgress();
    showEncryptionBadge(true);
    setTransferInfo(`Sending ${label} · ${formatSize(totalBytes)}`);
    showFileList(files);
  });

  const sending = sendFiles(files, channels, {
    maxMessageSize: () => s.conns[0].maxMessageSize,
    signal: s.abort.signal,
    onStart: () => {
      startTransfer();
      wsSend({
        type: 'transfer-start',
        fileName: files.length === 1 ? files[0].name : `${files.length} files`,
        fileSize: totalBytes,
        fileCount: files.length,
      });
    },
    onFileStart: (idx) => updateFileStatus(idx, 'sending'),
    onFileComplete: (idx) => updateFileStatus(idx, 'done'),
    onProgress: (bytes) => showTransferProgress(bytes, totalBytes),
  });

  s.conns.forEach(async (conn, i) => {
    try {
      wsSend({ type: 'offer', sdp: await conn.createOffer(), session: s.id, conn: i });
    } catch (err) {
      if (i === 0) s.abort.abort(err);
    }
  });

  try {
    await sending;
    if (session !== s) return;
    endTransfer('done');
    closeSession();

    const durationMs = Math.max(1, Date.now() - transferStart);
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
      `Sent ${label} (${formatSize(totalBytes)}) in ${formatDuration(durationMs)}`;
  } catch (err) {
    if (session !== s) return; // replaced by a newer attempt
    console.error('[send]', err);
    endTransfer('idle');
    closeSession();
    wsSend({ type: 'transfer-failed', reason: err.message });
    showView('error');
    document.getElementById('error-message').textContent = `Transfer failed: ${err.message}`;
  }
}

/* ── Receiver flow ────────────────────────────────────────── */
async function handleOffer(msg) {
  const s = session?.id === msg.session ? session : openReceiverSession(msg.session);
  const isControl = msg.conn === 0;
  const conn = addConnection(s, msg.conn);
  let channel = null;

  conn.onChannel = (ch) => {
    channel = ch;
    s.receiver.addChannel(ch, isControl);
  };
  conn.onFailed = () => {
    if (isControl || channel?.readyState === 'open') {
      s.receiver.fail(new Error('Could not keep a direct connection to the sender'));
    }
  };
  await conn.acceptOffer(msg.sdp);
  wsSend({ type: 'answer', sdp: conn.localDescription, session: s.id, conn: msg.conn });
}

function openReceiverSession(id) {
  const s = openSession(id);
  s.receiver = createReceiver({
    onStart: (files) => {
      if (session !== s) return;
      startTransfer();
      showView('transfer');
      resetProgress();
      showEncryptionBadge(true);
      const size = formatSize(files.reduce((sum, f) => sum + f.size, 0));
      setTransferInfo(files.length === 1
        ? `Receiving: ${files[0].name} (${size})`
        : `Receiving ${files.length} files · ${size}`);
    },
    onProgress: showTransferProgress,
    onComplete: (fileCount, totalSize) => {
      endTransfer('done');
      showView('done');
      document.getElementById('done-message').textContent =
        `Received ${fileCount} file${fileCount > 1 ? 's' : ''} (${formatSize(totalSize)}) in ${formatDuration(Date.now() - transferStart)}`;
    },
    onError: (err) => {
      if (session !== s) return;
      console.error('[recv]', err);
      endTransfer('idle');
      showView('error');
      document.getElementById('error-message').textContent = `Receive failed: ${err.message}`;
    },
  });
  return s;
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
    phase = 'idle';
    closeSession();
    resetProgress();
    hideFileList();
    showView('pick');
    location.hash = '';
  });
});
