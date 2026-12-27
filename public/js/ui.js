/* ── View switching ───────────────────────────────────────── */
export function showView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
}

/* ── Progress ─────────────────────────────────────────────── */
export function updateProgress(pct) {
  const bar = document.getElementById('progress-bar');
  const txt = document.getElementById('progress-text');
  if (bar) bar.style.width = `${pct}%`;
  if (txt) txt.textContent = `${pct}%`;
}

export function resetProgress() {
  updateProgress(0);
  setTransferInfo('');
  setSpeedInfo('');
  hideFileList();
}

/* ── Transfer info labels ─────────────────────────────────── */
export function setTransferInfo(text) {
  const el = document.getElementById('transfer-info');
  if (el) el.textContent = text;
}

export function setSpeedInfo(text) {
  const el = document.getElementById('speed-info');
  if (el) el.textContent = text;
}

export function setStatusText(text) {
  const el = document.getElementById('status-text');
  if (el) el.textContent = text;
}

/* ── Pause button ─────────────────────────────────────────── */
export function setPauseButton({ enabled, paused }) {
  const el = document.getElementById('btn-pause');
  if (!el) return;
  el.disabled = !enabled;
  el.textContent = paused ? 'Resume' : 'Pause';
}

/* ── Multi-file list ──────────────────────────────────────── */
export function showFileList(files) {
  const container = document.getElementById('file-list');
  if (!container) return;

  container.innerHTML = '';
  container.style.display = 'block';

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const row = document.createElement('div');
    row.className = 'file-row';
    row.id = `file-row-${i}`;
    row.innerHTML = `
      <span class="file-name">${escapeHtml(f.name)}</span>
      <span class="file-size">${formatSize(f.size)}</span>
      <span class="file-status" id="file-status-${i}">queued</span>
    `;
    container.appendChild(row);
  }
}

export function updateFileStatus(index, status) {
  const el = document.getElementById(`file-status-${index}`);
  if (el) {
    el.textContent = status;
    el.className = `file-status ${status}`;
  }
}

export function hideFileList() {
  const container = document.getElementById('file-list');
  if (container) {
    container.innerHTML = '';
    container.style.display = 'none';
  }
}

/* ── Encryption badge ─────────────────────────────────────── */
export function showEncryptionBadge(on) {
  const el = document.getElementById('encryption-badge');
  if (el) el.style.display = on ? 'inline-block' : 'none';
}

/* ── Formatters ───────────────────────────────────────────── */
export function formatSize(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / 1024 ** i).toFixed(i > 0 ? 1 : 0) + ' ' + units[i];
}

export function formatSpeed(bps) {
  return formatSize(bps) + '/s';
}

export function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
