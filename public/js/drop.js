/** Let files and folders be dropped anywhere on the page. onDrop receives [{ file, path }]. */
export function acceptDrops({ enabled, onDrop }) {
  const mark = (on) => document.body.classList.toggle('dragging', on);

  window.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault(); // without this the browser would open the file instead
    e.dataTransfer.dropEffect = enabled() ? 'copy' : 'none';
    mark(enabled());
  });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) mark(false); });
  window.addEventListener('drop', async (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    mark(false);
    if (!enabled()) return;
    // Entries must be taken before the first await; the browser clears them afterwards.
    const entries = [...e.dataTransfer.items].map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
    const plain = [...e.dataTransfer.files].map((file) => ({ file, path: file.name }));
    const found = entries.length ? (await Promise.all(entries.map(readEntry))).flat() : plain;
    if (found.length) onDrop(found);
  });
}

async function readEntry(entry) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject)).catch(() => null);
    return file ? [{ file, path: entry.fullPath.replace(/^\//, '') }] : [];
  }
  const reader = entry.createReader();
  const children = [];
  for (;;) { // returns at most 100 entries at a time
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject)).catch(() => []);
    if (!batch.length) break;
    children.push(...batch);
  }
  const found = [];
  for (const child of children) found.push(...await readEntry(child));
  return found;
}
