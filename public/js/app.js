import { Outbound } from './outbound.js';
import { Inbound } from './inbound.js';
import { loadIceServers } from './rtc.js';
import { canSaveToFolder } from './storage.js';
import { FAREWELL_MS } from './transfer-state.js';
import { acceptDrops } from './drop.js';
import { generateQR } from './qr.js';
import { keepAwake } from './wake.js';
import { startCat } from './cat.js';
import {
  showView, currentView, setText, setHidden, showMessage, showProgress, describeSpeed, showRoute,
  ask, stopAsking, showList, showDownloads, formatSize, formatDuration, countFiles,
} from './ui.js';

/** Parallel connections per receiver — see transfer.js for why this is faster. */
const LANES = 8;
const LANES_MULTI = 4; // several receivers already mean several connections
const PING_MS = 60_000;
const RECONNECT_MS = 2_000;
const PONG_TIMEOUT_MS = 4_000;
const ICE_REFRESH_MS = 60 * 60 * 1000; // relay credentials expire

/* ── State ────────────────────────────────────────────────── */
let ws = null;
let reconnectTimer = null;
let pongTimer = null;
let pendingRequest = null; // a create or join made before the socket was open
let room = null;     // { code, token, role: 'sender' | 'receiver', multi, closing }
let errorBox = 'join-error'; // where to show the server's answer to our last request

// Sender
let batch = null;    // { files, paths, total } chosen for sending
const receivers = new Map(); // peer id → { name, online, outbound }
let receiverCount = 0;
let setFileStatus = () => {};

// Receiver
let inbound = null;

const $ = (id) => document.getElementById(id);

/* ── Server connection ────────────────────────────────────── */
/** Open a new signaling socket (replacing any old one) and reclaim our seat, if any. */
function connect() {
  clearTimeout(reconnectTimer);
  const old = ws;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${proto}://${location.host}/ws`);
  ws = socket;
  old?.close();

  socket.onopen = () => {
    if (room) send({ type: 'resume', code: room.code, token: room.token });
    else if (pendingRequest) send(pendingRequest);
    pendingRequest = null;
  };
  socket.onclose = () => {
    if (ws === socket) reconnectSoon();
  };
  socket.onmessage = (e) => {
    if (ws !== socket) return;
    clearTimeout(pongTimer);
    pongTimer = null;
    handleMessage(JSON.parse(e.data)).catch((err) => console.error('[signal]', err))
      .finally(busyChanged);
  };
}

/** After sleeping or changing networks: is the server still there? If not, reconnect now. */
function checkConnection() {
  if (ws?.readyState === WebSocket.CONNECTING) return;
  if (ws?.readyState !== WebSocket.OPEN) { connect(); return; }
  send({ type: 'ping' });
  pongTimer ??= setTimeout(() => { pongTimer = null; connect(); }, PONG_TIMEOUT_MS);
}

/** Also used when a peer connection drops: after a network change the socket may be silently dead. */
function reconnectSoon() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, RECONNECT_MS);
}

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** Ask for a room now, or as soon as we're connected. */
function requestRoom(msg) {
  loadIceServers(); // fresh relay credentials, in case they failed to load or expired
  if (ws?.readyState === WebSocket.OPEN) send(msg);
  else pendingRequest = msg;
}

function leaveRoom(reason) {
  if (!room) return;
  room = null;
  send({ type: 'leave', reason });
}

/** Leave once a final "cancelled" has had time to reach the other side directly. */
function leaveRoomSoon(reason) {
  const leaving = room;
  setTimeout(() => { if (room === leaving) leaveRoom(reason); }, FAREWELL_MS);
}

/* ── Messages from the server ─────────────────────────────── */
async function handleMessage(msg) {
  switch (msg.type) {
    case 'room-created':
      room = { code: msg.code, token: msg.token, role: 'sender', multi: msg.multi };
      catchBackButton();
      showRoom(msg.hasPassword);
      break;

    case 'room-joined':
      room = { code: msg.code, token: msg.token, role: 'receiver' };
      catchBackButton();
      newInbound();
      setText('receive-status', 'Waiting for the sender to pick files…');
      showView('receive-wait');
      break;

    case 'room-resumed':
      if (room?.role === 'sender') {
        const known = new Set(msg.peers.map((p) => p.id));
        for (const id of [...receivers.keys()]) if (!known.has(id)) removeReceiver(id, 'left');
        for (const { id, online } of msg.peers) setReceiverOnline(id, online);
      }
      break;

    case 'peer-joined':
    case 'peer-resumed':
      if (room?.role === 'sender') setReceiverOnline(msg.peer, true);
      break;

    case 'peer-left':
      if (room?.role === 'sender') setReceiverOnline(msg.peer, false);
      break;

    case 'peer-gone':
      if (room?.role === 'sender') removeReceiver(msg.peer, msg.reason);
      else senderGone(msg.reason);
      break;

    case 'transfer-failed':
      // Usually the direct connection has already told us why.
      if (inbound && !inbound.finished) inbound.fail(new Error(msg.message || 'The sender stopped the transfer'));
      break;

    case 'offer':
      if (inbound?.state === 'failed') break;
      setText('receive-status', 'Connecting to the sender…');
      await inbound?.handle(msg);
      break;

    case 'answer':
    case 'ice-candidate':
      if (room?.role === 'sender') await receivers.get(msg.peer)?.outbound?.handle(msg);
      else await inbound?.handle(msg);
      break;

    case 'resume-failed':
    case 'room-expired':
      roomLost();
      break;

    case 'error':
      if (!room) {
        batch = null; // chosen by dropping files, but there's no room to send them in
        const el = $(errorBox);
        el.textContent = msg.message === 'Room not found'
          ? 'Room not found. Check the code, or ask the sender for a new link.' : msg.message;
        el.hidden = false;
      }
      console.warn('[server]', msg.message);
      break;
  }
}

/** The server no longer knows our room. Running transfers don't need it, unless they drop. */
function roomLost() {
  room = null;
  const reason = new Error('The room is no longer available');
  if (inbound) {
    if (needsServer(inbound)) inbound.fail(reason);
  } else if (batch && receivers.size) {
    for (const { outbound } of receivers.values()) {
      if (outbound && needsServer(outbound)) outbound.fail(reason);
    }
  } else if (currentView() !== 'pick') {
    showMessage('Room expired', 'Please start a new transfer.');
  }
}

const needsServer = (transfer) => ['waiting', 'connecting', 'reconnecting'].includes(transfer.state);

/* ── Sender: room and receivers ───────────────────────────── */
function createRoom() {
  errorBox = 'create-error';
  setHidden(errorBox, true);
  requestRoom({
    type: 'create',
    password: $('create-password').value || undefined,
    multi: $('create-multi').checked,
  });
}

function showRoom(hasPassword) {
  const link = `${location.origin}/#${room.code}`;
  setText('room-code', room.code);
  setText('room-link', link);
  setHidden('password-badge', !hasPassword);
  generateQR(link, $('qr'));

  const text = `I'm sending you files. Open this link to receive them${hasPassword ? ' (ask me for the password)' : ''}:`;
  $('btn-whatsapp').href = `https://wa.me/?text=${encodeURIComponent(`${text} ${link}`)}`;

  $('btn-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setText('btn-copy', 'Copied');
    } catch {
      setText('btn-copy', 'Copy failed');
    }
    setTimeout(() => setText('btn-copy', 'Copy link'), 2000);
  };
  $('btn-share').hidden = !navigator.share;
  $('btn-share').onclick = () =>
    navigator.share({ title: 'Kleis', text, url: link }).catch(() => { /* dismissed */ });

  showSenderWaiting();
}

/** Before sending: show the code until someone joins, then ask for files if none are chosen yet. */
function showSenderWaiting() {
  const online = [...receivers.values()].filter((r) => r.online).length;
  setText('queued-info', batch
    ? `Ready to send: ${countFiles(batch.files.length)} · ${formatSize(batch.total)}`
    : 'You can drop files here now, or pick them once someone joins.');
  setText('peers-title', online > 1 ? `${online} receivers connected` : 'Receiver connected');
  setText('peers-hint', room?.multi ? `Others can still join with the code ${room.code}` : '');
  showView(online && !batch ? 'send-file' : 'send-wait');
}

function setReceiverOnline(id, online) {
  let receiver = receivers.get(id);
  if (!receiver) {
    receiver = { name: `Receiver ${++receiverCount}`, online, outbound: null };
    receivers.set(id, receiver);
  }
  receiver.online = online;
  if (!batch) showSenderWaiting();
  else if (online) sendTo(id);
  else receiver.outbound?.peerOffline();
}

function removeReceiver(id, reason) {
  const receiver = receivers.get(id);
  if (!receiver) return;
  receiver.online = false;
  const { outbound } = receiver;
  if (!outbound) {
    receivers.delete(id);
    if (!batch) showSenderWaiting();
    return;
  }
  // If only the server lost sight of them, a running transfer carries on.
  if (reason === 'timeout' && outbound.state === 'active') return;
  outbound.fail(new Error(reason === 'cancelled'
    ? 'The receiver cancelled the transfer'
    : 'The receiver left. They can join again with the same link while this page is open.'));
}

/* ── Sender: transfers ────────────────────────────────────── */
/** items: [{ file, path }] */
function chooseFiles(items) {
  if (!items.length || batch) return;
  batch = {
    files: items.map((i) => i.file),
    paths: items.map((i) => i.path),
    total: items.reduce((sum, i) => sum + i.file.size, 0),
  };
  if (!room) { createRoom(); return; }
  const online = [...receivers].filter(([, r]) => r.online);
  if (online.length) online.forEach(([id]) => sendTo(id));
  else showSenderWaiting();
}

function sendTo(id) {
  const receiver = receivers.get(id);
  if (!receiver.outbound) {
    // A receiver who left and rejoined is a new entry; drop the old, finished one.
    if (!room?.multi) {
      for (const [otherId, other] of receivers) if (otherId !== id && !other.online) receivers.delete(otherId);
    }
    receiver.outbound = new Outbound({
      batch,
      lanes: room?.multi ? LANES_MULTI : LANES,
      send: (msg) => send({ ...msg, peer: id }),
      onFile: (index, status) => { if (!room?.multi) setFileStatus(index, status); },
      onChange: renderSending,
      onDropped: reconnectSoon,
    });
    setFileStatus = showList('file-list', room?.multi ? [] : batch.files.map((f, i) => (
      { name: batch.paths[i], detail: formatSize(f.size), status: 'queued' })));
    showRoute(null);
    showView('transfer');
  }
  receiver.outbound.peerOnline();
}

const OUTBOUND_INFO = {
  waiting: 'The receiver is offline. Sending starts when they are back…',
  connecting: 'Connecting…',
  offered: 'Waiting for the receiver to accept…',
  reconnecting: 'Connection lost — reconnecting, progress is saved…',
};
const STILL_CONNECTING = 'Still connecting… If this takes long, put both devices on the same Wi-Fi or hotspot.';

function renderSending() {
  busyChanged();
  const all = [...receivers.values()].filter((r) => r.outbound);
  if (!all.length || !batch) return;
  if (all.every((r) => r.outbound.finished)) { finishSending(all); return; }

  const running = all.filter((r) => !r.outbound.finished);
  const active = running.filter((r) => r.outbound.state === 'active');
  const label = `${countFiles(batch.files.length)} · ${formatSize(batch.total)}`;

  if (!room?.multi && all.length === 1) {
    const { outbound } = all[0];
    showProgress({
      info: (outbound.state === 'connecting' && outbound.attempts > 1 && STILL_CONNECTING)
        || OUTBOUND_INFO[outbound.state] || `Sending ${label}`,
      bytes: outbound.bytes,
      total: outbound.total,
      status: describeSpeed(outbound),
      paused: outbound.paused,
      canPause: outbound.state === 'active',
    });
    showRoute(outbound.route);
    return;
  }

  // Failed receivers are left out of the totals, or the bar could never fill up.
  const counted = all.filter((r) => r.outbound.state !== 'failed');
  const paused = active.length > 0 && active.every((r) => r.outbound.paused);
  const speed = active.reduce((sum, r) => sum + r.outbound.speed, 0);
  showProgress({
    info: `Sending ${label} to ${counted.length} receiver${counted.length === 1 ? '' : 's'}`
      + (room ? ` · others can join with ${room.code}` : ''),
    bytes: counted.reduce((sum, r) => sum + r.outbound.bytes, 0),
    total: batch.total * counted.length,
    status: describeSpeed({ paused, speed, timeLeft: null }),
    paused,
    canPause: active.length > 0,
  });
  showList('peer-list', all.map(({ name, outbound: o }) => ({
    name,
    detail: o.state === 'active'
      ? `${Math.floor((o.bytes / (o.total || 1)) * 100)}% ${describeSpeed(o)}`.trim()
      : { done: '', failed: o.error?.message, offered: 'waiting to accept', reconnecting: 'reconnecting', waiting: 'offline' }[o.state] ?? 'connecting',
    status: o.state === 'done' || o.state === 'failed' ? o.state : '',
  })));
}

function finishSending(all) {
  const done = all.filter((r) => r.outbound.state === 'done');
  const label = `${countFiles(batch.files.length)} (${formatSize(batch.total)})`;
  if (!done.length) {
    showMessage('Not sent', all.at(-1).outbound.error.message);
    return;
  }
  const slowest = Math.max(...done.map((r) => r.outbound.durationMs));
  setText('done-message', all.length === 1
    ? `Sent ${label} in ${formatDuration(slowest)}`
    : `Sent ${label} to ${done.length} of ${all.length} receivers`);
  setText('done-hint', room?.multi && !room.closing ? `Others can still join with ${room.code} while this page is open.` : '');
  setText('btn-new', 'New transfer');
  showDownloads('saved-list', []);
  showView('done');
  // A single-receiver room has done its job; don't let the link be used again.
  if (!room?.multi && !room?.closing) leaveRoom();
}

/* ── Receiver ─────────────────────────────────────────────── */
function joinRoom() {
  const code = $('join-code').value.trim();
  if (!code) return;
  errorBox = 'join-error';
  setHidden(errorBox, true);
  requestRoom({ type: 'join', code, password: $('join-password').value || undefined });
}

function newInbound() {
  inbound = new Inbound({ send, onChange: renderReceiving, onDropped: reconnectSoon });
}

function senderGone(reason) {
  if (!inbound || inbound.finished) return;
  if (reason === 'timeout' && inbound.state === 'active') return; // still flowing directly
  room = null;
  inbound.fail(new Error(reason === 'cancelled' ? 'The sender cancelled the transfer' : 'The sender left'));
}

let shownState = null;

function renderReceiving() {
  if (!inbound) return; // went home meanwhile
  busyChanged();
  const { state, files } = inbound;
  const label = files.length === 1
    ? `${files[0].name} (${formatSize(inbound.total)})`
    : `${countFiles(files.length)} · ${formatSize(inbound.total)}`;

  if (state !== shownState) {
    shownState = state;
    if (state === 'offered') {
      setText('offer-info', `${countFiles(files.length)} · ${formatSize(inbound.total)}`);
      showList('offer-list', files.map((f) => ({ name: f.path, detail: formatSize(f.size) })));
      setHidden('btn-accept-folder', !canSaveToFolder());
      showView('offer');
    } else if (state === 'done') {
      setText('done-message', `Received ${label} in ${formatDuration(inbound.durationMs)}`);
      const { downloads } = inbound;
      setText('done-hint', downloads.length ? `Check your downloads. If something is missing, save it here before closing this page:` : '');
      showDownloads('saved-list', downloads);
      setText('btn-new', 'Send your own files');
      showView('done');
    } else if (state === 'failed') {
      showMessage('Not received', inbound.error.message);
      leaveRoomSoon('cancelled');
    } else if (currentView() !== 'transfer') {
      showList('file-list', []);
      showList('peer-list', []);
      showRoute(null);
      showView('transfer');
    }
  }
  if (currentView() !== 'transfer') return;

  const complete = inbound.bytes === inbound.total && state === 'active';
  showProgress({
    info: state === 'reconnecting' ? OUTBOUND_INFO.reconnecting
      : state === 'active' ? `${complete ? 'Saving' : 'Receiving'} ${label}` : 'Starting…',
    bytes: inbound.bytes,
    total: inbound.total,
    status: complete ? '' : describeSpeed(inbound),
    paused: inbound.paused,
    canPause: state === 'active' && !complete,
  });
  showRoute(inbound.route);
}

async function acceptOffer(options) {
  const buttons = [$('btn-accept'), $('btn-accept-folder')];
  buttons.forEach((b) => { b.disabled = true; }); // one save dialog at a time
  try {
    await inbound?.accept(options);
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

/* ── Both ─────────────────────────────────────────────────── */
function transfers() {
  if (inbound) return [inbound];
  return [...receivers.values()].map((r) => r.outbound).filter((o) => o && !o.finished);
}

/** Something would be lost if this page went to sleep or closed. */
function busy() {
  if (inbound) return !inbound.finished;
  const outbounds = [...receivers.values()].map((r) => r.outbound).filter(Boolean);
  return outbounds.length ? outbounds.some((o) => !o.finished) : !!room;
}

function busyChanged() {
  keepAwake(busy()); // a phone that locks its screen suspends the page, and the transfer with it
  if (!busy()) stopAsking(); // nothing left to lose
}

function togglePause() {
  const active = transfers().filter((t) => t.state === 'active');
  const paused = !active.every((t) => t.paused);
  active.forEach((t) => t.setPaused(paused));
}

async function cancelTransfer() {
  const sure = await ask({
    title: 'Stop this transfer?',
    text: 'It stops for both of you, and what was sent so far is discarded.',
    yes: 'Stop it',
    no: 'Keep going',
  });
  if (!sure) return;
  if (room) room.closing = true;
  transfers().forEach((t) => t.cancel());
  if (room?.role === 'sender') leaveRoomSoon('cancelled');
}

/** Back to the first screen, but never by accident. */
async function goHome() {
  if (busy() && !await ask(leaveQuestion())) return;
  transfers().forEach((t) => t.cancel());
  startOver();
}

function leaveQuestion() {
  const running = transfers().filter((t) => t.started && !t.finished);
  if (running.length) {
    const bytes = running.reduce((sum, t) => sum + t.bytes, 0);
    const total = running.reduce((sum, t) => sum + t.total, 0);
    return {
      title: 'Leave and stop the transfer?',
      text: `It's ${total ? Math.floor((bytes / total) * 100) : 0}% done. If you leave, it stops for everyone and starts again from zero next time.`,
      yes: 'Leave anyway',
      no: 'Stay',
    };
  }
  return {
    title: 'Leave this room?',
    text: inbound ? 'You will need to join again to get the files.' : `The code ${room?.code ?? ''} and its link will stop working.`,
    yes: 'Leave',
    no: 'Stay',
  };
}

/**
 * Every screen lives at the same address, so the Back button would leave the
 * site. Give it an extra step to undo, which we turn into "go home".
 */
let hashInRoom = '';
function catchBackButton() {
  hashInRoom = location.hash;
  if (!history.state?.inRoom) history.pushState({ inRoom: true }, '');
}
window.addEventListener('popstate', () => {
  if (currentView() === 'pick' || history.state?.inRoom || location.hash !== hashInRoom) return;
  if (busy()) history.pushState({ inRoom: true }, ''); // so the next Back is caught too
  goHome();
});

function startOver() {
  leaveRoom();
  inbound?.downloads.forEach(({ url }) => URL.revokeObjectURL(url));
  showDownloads('saved-list', []);
  batch = null;
  inbound = null;
  shownState = null;
  receivers.clear();
  busyChanged();
  receiverCount = 0;
  $('join-code').value = '';
  $('file-input').value = '';
  $('folder-input').value = '';
  showList('file-list', []);
  showList('peer-list', []);
  document.body.classList.remove('invited');
  showView('pick');
  history.replaceState(null, '', location.pathname);
}

/* ── Wiring ───────────────────────────────────────────────── */
function pickedFiles(input) {
  return Array.from(input.files, (file) => ({ file, path: file.webkitRelativePath || file.name }));
}

connect();
loadIceServers();
setInterval(loadIceServers, ICE_REFRESH_MS);
// Keeps the room open, and a sleepy free host awake, for as long as this page is.
setInterval(() => { if (room) send({ type: 'ping' }); }, PING_MS);
// Closing or reloading the page can't be resumed, so don't keep the other side waiting.
window.addEventListener('pagehide', (e) => { if (!e.persisted) leaveRoom(); });
window.addEventListener('beforeunload', (e) => {
  if (busy()) e.preventDefault();
});
window.addEventListener('online', checkConnection);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (room) checkConnection();
  busyChanged();
});

function openInvite() {
  const invite = location.hash.slice(1);
  if (!invite) return;
  $('join-code').value = invite;
  document.body.classList.add('invited');
}
openInvite();
// Another link pasted into this tab doesn't reload the page.
window.addEventListener('hashchange', () => {
  if (currentView() === 'pick') openInvite();
  else if (location.hash.length > 1 && !busy()) location.reload();
});

$('btn-send').addEventListener('click', createRoom);
$('btn-join').addEventListener('click', joinRoom);
$('btn-pick-file').addEventListener('click', () => $('file-input').click());
$('btn-folder').addEventListener('click', () => $('folder-input').click());
$('file-input').addEventListener('change', (e) => chooseFiles(pickedFiles(e.target)));
$('folder-input').addEventListener('change', (e) => chooseFiles(pickedFiles(e.target)));
$('btn-accept').addEventListener('click', () => acceptOffer());
$('btn-accept-folder').addEventListener('click', () => acceptOffer({ toFolder: true }));
$('btn-decline').addEventListener('click', () => inbound?.decline());
$('btn-pause').addEventListener('click', togglePause);
$('btn-cancel').addEventListener('click', cancelTransfer);
$('btn-new').addEventListener('click', startOver);
for (const id of ['btn-home', 'logo']) {
  $(id).addEventListener('click', (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return; // a new tab is fine
    e.preventDefault();
    if (currentView() !== 'pick' || document.body.classList.contains('invited')) goHome();
  });
}
startCat($('cat'), $('cat-text'));

acceptDrops({
  enabled: () => !batch && !document.body.classList.contains('invited') && ['pick', 'send-wait', 'send-file'].includes(currentView()),
  onDrop: chooseFiles,
});
