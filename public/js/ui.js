/**
 * Thin DOM helpers — no framework.
 */

const $ = (sel) => document.querySelector(sel);

/** Show one view, hide all others. */
export function showView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  const target = $(`#${id}`);
  if (target) target.classList.add('active');
}

/** Update the progress bar + stat labels. */
export function updateProgress(pct, speedBps, etaSec) {
  $('#progress-fill').style.width = `${pct.toFixed(1)}%`;
  $('#progress-pct').textContent = `${pct.toFixed(1)}%`;
  $('#progress-speed').textContent = formatSpeed(speedBps);
  $('#progress-eta').textContent = etaSec > 0 ? `~${formatTime(etaSec)} left` : '—';
}

/** Set file name + size on the transfer view. */
export function setTransferInfo(name, sizeBytes) {
  $('#transfer-name').textContent = name;
  $('#transfer-size').textContent = formatSize(sizeBytes);
}

/** Reset progress bar to 0. */
export function resetProgress() {
  $('#progress-fill').style.width = '0%';
  $('#progress-pct').textContent = '0%';
  $('#progress-speed').textContent = '—';
  $('#progress-eta').textContent = '—';
}

// ── Formatters ─────────────────────────────────────────────────

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatSpeed(bps) {
  if (bps <= 0) return '—';
  if (bps < 1024) return `${bps.toFixed(0)} B/s`;
  if (bps < 1024 ** 2) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${(bps / 1024 ** 2).toFixed(1)} MB/s`;
}

function formatTime(sec) {
  if (sec < 60) return `${Math.ceil(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.ceil(sec % 60);
  return `${m}m ${s}s`;
}
