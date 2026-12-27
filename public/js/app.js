import { RTCConnection } from './rtc.js';
import { sendFiles, createReceiver, ConnectionLostError } from './transfer.js';
import { generateKey } from './crypto.js';
import { generateQR } from './qr.js';
import {
  showView, updateProgress, resetProgress,
  setTransferInfo, setSpeedInfo, setStatusText,
  showFileList, updateFileStatus, hideFileList,
  showEncryptionBadge, setPauseButton, formatSize, formatSpeed, formatDuration,
} from './ui.js';

/** Parallel connections per transfer — see transfer.js for why this is faster. */
const CONNECTIONS = 8;
const KEEP_ALIVE_MS = 60_000;
const RECONNECT_MS = 2_000;
const CONNECT_TIMEOUT_MS = 30_000;
/** How long to keep trying to resume; the server holds the room for RESUME_GRACE_MS. */
const RESUME_WINDOW_MS = 300_000;

/* ── State ────────────────────────────────────────────────── */
let ws = null;
let session = null;       // { id, conns, abort } — one set of peer connections
let roomCode = null;
let role = null;          // 'sender' | 'receiver'
let resumeToken = null;   // proves to the server that a room seat is ours
let reconnectTimer = null;
let outgoing = null;      // sender: { id, key, files, totalBytes, label, started }
let receiver = null;      // receiver: keeps received data across reconnects
let transferStart = 0;
let speedFrom = { bytes: 0, time: 0 }; // speed is measured since the last (re)start
let bytesDone = 0;
let keepAlive = null;
let giveUpTimer = null;
let pausedAt = 0;         // when someone pressed Pause; 0 while running
let sendPause = null;     // tells the other side about our Pause button
// Files flow directly between browsers, so once a transfer is 'active' (or 'done')
// trouble with the signaling server must not interrupt it.
let phase = 'idle';       // 'idle' | 'active' | 'reconnecting' (connection lost) | 'done'

/* ── WebSocket ────────────────────────────────────────────── */
/** Open a new signaling socket (replacing any old one) and reclaim our room seat, if any. */
function connect() {
  clearTimeout(reconnectTimer);
  const old = ws;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${proto}://${location.host}/ws`);
  ws = socket;
  old?.close();

  socket.onopen = () => {
    console.log('[ws] connected');
    if (resumeToken) wsSend({ type: 'resume', code: roomCode, token: resumeToken });
  };
  socket.onclose = () => {
    if (ws !== socket) return; // replaced
    console.log('[ws] disconnected');
    if (!resumeToken) return;
    if (phase === 'idle') setStatusText('Connection lost — reconnecting…');
    scheduleReconnect();
  };
  socket.onerror = (e) => console.error('[ws] error', e);
  socket.onmessage = (e) => { if (ws === socket) handleSignal(JSON.parse(e.data)); };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, RECONNECT_MS);
}

function wsSend(data) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(data));
}

/* ── Signal handler ───────────────────────────────────────── */
async function handleSignal(msg) {
  switch (msg.type) {

    case 'room-created':
      roomCode = msg.code;
      resumeToken = msg.token;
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
      resumeToken = msg.token;
      setStatusText('Connected — waiting for files…');
      showView('receive-wait');
      break;

    case 'room-resumed':
      if (msg.peerOnline) resumeSending();
      else if (phase === 'reconnecting') setTransferInfo('Waiting for the other device to come back…');
      else if (phase === 'idle') setStatusText('Reconnected — waiting for peer…');
      break;

    case 'resume-failed':
    case 'room-expired':
      resumeToken = null;
      if (phase === 'reconnecting') {
        giveUp('The room is no longer available');
      } else if (phase === 'idle') {
        showError('The room has expired. Please start a new transfer.');
      }
      break;

    case 'peer-joined':
      // Someone new took the receiver's seat; they have none of an earlier transfer.
      endTransfer('idle');
      closeSession();
      outgoing = null;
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
      resumeSending();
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
  session = { id, conns: [], abort: new AbortController() };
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

/** Data starts flowing: a new transfer, or a paused one that already has bytesHeld. */
function startTransfer(bytesHeld) {
  if (phase === 'idle' || phase === 'done') transferStart = Date.now();
  phase = 'active';
  setPauseButton({ enabled: true, paused: !!pausedAt });
  if (pausedAt) setSpeedInfo('Paused');
  bytesDone = bytesHeld;
  speedFrom = { bytes: bytesHeld, time: Date.now() };
  clearTimeout(giveUpTimer);
  clearInterval(keepAlive);
  keepAlive = setInterval(() => wsSend({ type: 'ping' }), KEEP_ALIVE_MS);
}

function endTransfer(nextPhase) {
  phase = nextPhase;
  pausedAt = 0;
  sendPause = null;
  setPauseButton({ enabled: false, paused: false });
  clearInterval(keepAlive);
  clearTimeout(giveUpTimer);
}

/** Pause or Resume was pressed, here or on the other side. */
function showPaused(paused) {
  if (phase !== 'active' || paused === !!pausedAt) return;
  if (paused) {
    pausedAt = Date.now();
  } else {
    transferStart += Date.now() - pausedAt; // paused time doesn't count towards duration or speed
    pausedAt = 0;
    speedFrom = { bytes: bytesDone, time: Date.now() };
  }
  setPauseButton({ enabled: true, paused });
  setSpeedInfo(paused ? 'Paused' : '');
}

/** The peer connection dropped mid-transfer: reconnect and carry on where we stopped. */
function reconnectTransfer() {
  if (phase !== 'reconnecting') {
    phase = 'reconnecting';
    giveUpTimer = setTimeout(
      () => giveUp('Connection lost and could not be restored'), RESUME_WINDOW_MS);
  }
  closeSession();
  setPauseButton({ enabled: false, paused: !!pausedAt });
  setTransferInfo('Connection lost — reconnecting, progress is saved…');
  setSpeedInfo('');
  // Always use a fresh socket: after a network change the old one may be silently dead.
  scheduleReconnect();
}

function giveUp(reason) {
  const err = new Error(reason);
  if (role === 'receiver') receiver?.fail(err);
  else failSending(err);
  // Leave the room so a late reconnect can't restart the transfer from zero.
  resumeToken = null;
  clearTimeout(reconnectTimer);
  ws?.close();
}

function showError(text) {
  showView('error');
  document.getElementById('error-message').textContent = text;
}

function showTransferProgress(bytes, total) {
  bytesDone = bytes;
  updateProgress(total ? Math.floor((bytes / total) * 100) : 100);
  const elapsed = Date.now() - speedFrom.time;
  if (elapsed > 500 && !pausedAt) setSpeedInfo(formatSpeed(((bytes - speedFrom.bytes) / elapsed) * 1000));
}

/* ── Sender flow ──────────────────────────────────────────── */
async function startSending(input) {
  const files = Array.from(input.files);
  if (!files.length) return;
  outgoing = {
    id: randomId(),
    key: await generateKey(),
    files,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    label: `${files.length} file${files.length > 1 ? 's' : ''}`,
    started: false,
  };
  await sendOutgoing();
}

/** Both peers are reachable again. Does nothing if the transfer itself never stopped. */
function resumeSending() {
  if (outgoing && (phase === 'reconnecting' || phase === 'idle')) sendOutgoing();
}

/** One attempt at sending `outgoing`; the receiver tells us what it already has. */
async function sendOutgoing() {
  const s = openSession(randomId());
  const transfer = outgoing;
  const { files, totalBytes, label } = transfer;

  const channels = [];
  for (let i = 0; i < CONNECTIONS; i++) {
    const conn = addConnection(s, i);
    const channel = conn.createChannel('file-transfer');
    channels.push(channel);
    conn.onFailed = () => {
      // Extra connections that never came up are fine; the rest carry the load.
      if (i === 0 || channel.readyState === 'open') {
        s.abort.abort(new ConnectionLostError('Could not keep a direct connection to the receiver'));
      }
    };
  }

  const connectTimer = setTimeout(
    () => s.abort.abort(new ConnectionLostError('Could not connect to the receiver')), CONNECT_TIMEOUT_MS);
  channels[0].addEventListener('open', () => {
    clearTimeout(connectTimer);
    if (transfer.started) return; // resuming: the transfer view is already up
    showView('transfer');
    resetProgress();
    showEncryptionBadge(true);
    setTransferInfo(`Sending ${label} · ${formatSize(totalBytes)}`);
    showFileList(files);
  });

  const sending = sendFiles(files, channels, {
    transferId: transfer.id,
    key: transfer.key,
    maxMessageSize: () => s.conns[0].maxMessageSize,
    signal: s.abort.signal,
    paused: !!pausedAt,
    onPause: showPaused,
    onStart: (bytesHeld, setPaused) => {
      sendPause = setPaused;
      startTransfer(bytesHeld);
      setTransferInfo(`Sending ${label} · ${formatSize(totalBytes)}`);
      if (transfer.started) return;
      transfer.started = true;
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
    outgoing = null;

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
    if (transfer.started && err instanceof ConnectionLostError) reconnectTransfer();
    else failSending(err);
  } finally {
    clearTimeout(connectTimer);
  }
}

function failSending(err) {
  console.error('[send]', err);
  endTransfer('idle');
  outgoing = null;
  // Give the message telling the receiver why a moment to get out.
  const ended = session;
  session = null;
  setTimeout(() => ended?.conns.forEach((c) => c.close()), 1000);
  wsSend({ type: 'transfer-failed', reason: err.message });
  showError(`Transfer failed: ${err.message}`);
}

/* ── Receiver flow ────────────────────────────────────────── */
async function handleOffer(msg) {
  if (session?.id !== msg.session) {
    clearTimeout(reconnectTimer);
    openSession(msg.session);
    receiver ??= openReceiver();
    receiver.attach();
  }
  const s = session;
  const isControl = msg.conn === 0;
  const conn = addConnection(s, msg.conn);
  let channel = null;

  const lost = () => {
    if (session !== s) return;
    if (phase === 'active' || phase === 'reconnecting') reconnectTransfer();
    else if (phase === 'idle') {
      receiver?.fail(new Error('Connection to sender lost'));
    }
  };
  conn.onChannel = (ch) => {
    channel = ch;
    ch.addEventListener('close', lost);
    receiver.addChannel(ch, isControl);
  };
  conn.onFailed = () => {
    if (isControl || channel?.readyState === 'open') lost();
  };
  await conn.acceptOffer(msg.sdp);
  wsSend({ type: 'answer', sdp: conn.localDescription, session: s.id, conn: msg.conn });
}

function openReceiver() {
  const self = createReceiver({
    onStart: (files, bytesHeld) => {
      if (receiver !== self) return;
      const resumed = phase === 'reconnecting' || phase === 'active';
      sendPause = self.setPaused;
      startTransfer(bytesHeld);
      if (!resumed) {
        showView('transfer');
        resetProgress();
        showEncryptionBadge(true);
      }
      const size = formatSize(files.reduce((sum, f) => sum + f.size, 0));
      setTransferInfo(files.length === 1
        ? `Receiving: ${files[0].name} (${size})`
        : `Receiving ${files.length} files · ${size}`);
    },
    onPause: showPaused,
    onProgress: showTransferProgress,
    onComplete: (fileCount, totalSize) => {
      if (receiver !== self) return;
      endTransfer('done');
      showView('done');
      document.getElementById('done-message').textContent =
        `Received ${fileCount} file${fileCount > 1 ? 's' : ''} (${formatSize(totalSize)}) in ${formatDuration(Date.now() - transferStart)}`;
    },
    onError: (err) => {
      if (receiver !== self) return;
      console.error('[recv]', err);
      receiver = null;
      endTransfer('idle');
      showError(`Receive failed: ${err.message}`);
    },
  });
  return self;
}

function randomId() {
  return Math.random().toString(36).slice(2);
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
    await startSending(e.target);
  });

  // Folder picker
  document.getElementById('btn-folder')?.addEventListener('click', () => {
    const input = document.getElementById('folder-input');
    if (input) input.click();
  });
  document.getElementById('folder-input')?.addEventListener('change', async (e) => {
    await startSending(e.target);
  });

  // Pick file button
  document.getElementById('btn-pick-file')?.addEventListener('click', () => {
    document.getElementById('file-input')?.click();
  });

  // Pause / resume
  document.getElementById('btn-pause')?.addEventListener('click', () => {
    const paused = !pausedAt;
    showPaused(paused);
    sendPause?.(paused);
  });

  // New transfer
  document.getElementById('btn-new')?.addEventListener('click', () => {
    roomCode = null;
    role = null;
    resumeToken = null;
    outgoing = null;
    receiver = null;
    endTransfer('idle');
    closeSession();
    connect(); // the old socket is still tied to the finished room
    resetProgress();
    hideFileList();
    showView('pick');
    location.hash = '';
  });
});
