let lock = null;
let wanted = false;

/**
 * Keep the screen on, or stop doing so. Browsers drop the lock whenever the page
 * is hidden, so call this again once it's visible. Does nothing where unsupported.
 */
export async function keepAwake(on) {
  wanted = on;
  if (!on) {
    lock?.release().catch(() => { /* already gone */ });
    lock = null;
    return;
  }
  if (lock || document.hidden || !navigator.wakeLock) return;
  const request = { release: async () => {} }; // holds the place while we wait
  lock = request;
  try {
    const granted = await navigator.wakeLock.request('screen');
    if (!wanted || lock !== request) { granted.release().catch(() => {}); return; }
    lock = granted;
    granted.addEventListener('release', () => { if (lock === granted) lock = null; });
  } catch {
    if (lock === request) lock = null; // e.g. battery saver
  }
}
