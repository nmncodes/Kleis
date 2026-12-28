const $ = (id) => document.getElementById(id);

/* ── View switching ───────────────────────────────────────── */
export function showView(id) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === id));
}

export function currentView() {
  return document.querySelector('.view.active')?.id;
}

export function setText(id, text) {
  const el = $(id);
  if (el && el.textContent !== text) el.textContent = text;
}

export function setHidden(id, hidden) {
  $(id).hidden = hidden;
}

export function showMessage(title, text) {
  setText('error-title', title);
  setText('error-message', text);
  showView('error');
}

/* ── "Are you sure?" ──────────────────────────────────────── */
/**
 * Resolves to true only if they press `yes`. Unlike confirm(), this doesn't
 * freeze the page, so a running transfer carries on meanwhile.
 */
export function ask({ title, text, yes, no }) {
  const dialog = $('ask');
  if (dialog.open) return Promise.resolve(false); // already asking
  setText('ask-title', title);
  setText('ask-text', text);
  setText('ask-yes', yes);
  setText('ask-no', no);
  dialog.returnValue = '';
  $('ask-yes').onclick = () => dialog.close('yes');
  $('ask-no').onclick = () => dialog.close();
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true });
  });
}

/** The question no longer matters; counts as a no. */
export function stopAsking() {
  if ($('ask').open) $('ask').close();
}

/* ── Transfer view ────────────────────────────────────────── */
export function showProgress({ info, bytes, total, status, paused, canPause }) {
  const pct = total ? Math.floor((bytes / total) * 100) : 0;
  setText('transfer-info', info);
  setText('progress-text', `${pct}%`);
  $('progress-bar').style.width = `${pct}%`;
  setText('speed-info', status);
  setText('btn-pause', paused ? 'Resume' : 'Pause');
  $('btn-pause').disabled = !canPause;
}

/** "1.2 MB/s · 3m 20s left", or what's holding the transfer up. */
export function describeSpeed({ paused, speed, timeLeft }) {
  if (paused) return 'Paused';
  if (!speed) return '';
  return `${formatSize(speed)}/s${timeLeft == null ? '' : ` · ${formatDuration(timeLeft)} left`}`;
}

const ROUTES = {
  local: 'Direct · same network',
  internet: 'Direct · over the internet',
  direct: 'Direct connection',
  relay: 'Through an encrypted relay (slower)',
};

export function showRoute(route) {
  setText('route-info', ROUTES[route] || '');
}

/* ── Lists ────────────────────────────────────────────────── */
const MAX_ROWS = 200; // a folder can hold thousands of files

/** rows: [{ name, detail, status? }]; returns a function to change one row's status. */
export function showList(id, rows) {
  const container = $(id);
  container.replaceChildren(...rows.slice(0, MAX_ROWS).map(({ name, detail, status }) => {
    const row = document.createElement('div');
    row.className = 'file-row';
    row.append(cell('file-name', name), cell('file-size', detail));
    if (status !== undefined) row.append(cell(`file-status ${status}`, status));
    return row;
  }));
  if (rows.length > MAX_ROWS) {
    container.append(cell('file-row', `…and ${rows.length - MAX_ROWS} more`));
  }
  container.hidden = rows.length === 0;

  return (index, status) => {
    const el = container.children[index]?.querySelector('.file-status');
    if (!el) return;
    el.textContent = status;
    el.className = `file-status ${status}`;
  };
}

/** Links to save received files again. downloads: [{ name, size, url }] */
export function showDownloads(id, downloads) {
  const container = $(id);
  container.replaceChildren(...downloads.map(({ name, size, url }) => {
    const row = document.createElement('div');
    row.className = 'file-row';
    const link = cell('file-save', 'Save', 'a');
    link.href = url;
    link.download = name;
    link.title = `Save ${name}`;
    row.append(cell('file-name', name), cell('file-size', formatSize(size)), link);
    return row;
  }));
  container.hidden = downloads.length === 0;
}

function cell(className, text, tag = 'span') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  el.title = text;
  return el;
}

/* ── Formatters ───────────────────────────────────────────── */
export function formatSize(bytes) {
  if (bytes < 1) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
}

export function formatDuration(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function countFiles(n) {
  return `${n} file${n === 1 ? '' : 's'}`;
}
