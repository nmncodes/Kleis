/**
 * Where received files end up. openStorage() returns
 *   { open(fileIndex) → sink, finish() → Promise, downloads? }
 * and a sink is { write(offset, data), close(), abort() }; writes may come in any order.
 *
 *   - a folder the user picked: files are written straight to disk, folders kept
 *   - a single big file: straight to disk through a save dialog
 *   - otherwise: collected as Blobs and downloaded; folders and long lists arrive as one .zip
 *
 * Browsers may block or drop downloads a page starts by itself, without telling it.
 * So `downloads` ([{ name, size, url }]) lets the user save each one again by hand.
 */

import { buildZip } from './zip.js';

const BLOCK_SIZE      = 4 * 1024 * 1024;   // chunks never cross these boundaries (see transfer.js)
const PICKER_MIN_SIZE = 100 * 1024 * 1024;
const MAX_DOWNLOADS   = 10;                // Chrome silently drops any more started at once

export const canSaveToFolder = () => typeof window.showDirectoryPicker === 'function';

/**
 * Must be called from a click, since browsers only then allow a save dialog.
 * Rejects with an AbortError if the user closes that dialog.
 */
export async function openStorage(files, { toFolder = false } = {}) {
  const paths = uniquePaths(files.map((f) => cleanPath(f.path)));

  if (toFolder) {
    const root = await window.showDirectoryPicker({ mode: 'readwrite' });
    return folderStorage(root, await avoidExisting(root, paths));
  }
  if (files.length === 1 && files[0].size > PICKER_MIN_SIZE && window.showSaveFilePicker) {
    const handle = await window.showSaveFilePicker({ suggestedName: paths[0].at(-1) });
    return { open: () => diskSink(async () => handle), finish: async () => {} };
  }
  return downloadStorage(files, paths);
}

// ── Straight to disk ───────────────────────────────────────────

function folderStorage(root, paths) {
  return {
    open: (index) => diskSink(async () => {
      const path = paths[index];
      let dir = root;
      for (const name of path.slice(0, -1)) dir = await dir.getDirectoryHandle(name, { create: true });
      try {
        return await dir.getFileHandle(path.at(-1), { create: true });
      } catch (err) {
        if (err.name !== 'TypeError') throw err;
        // Browsers refuse a few risky types such as .lnk; keep the data under a harmless name.
        return dir.getFileHandle(`${path.at(-1)}_`, { create: true });
      }
    }, { removeOnAbort: true }),
    finish: async () => {},
  };
}

/** Opens the file only when first needed, so big folders don't open thousands at once. */
function diskSink(getHandle, { removeOnAbort = false } = {}) {
  let opened = null;
  const open = () => (opened ??= (async () => {
    const handle = await getHandle();
    return { handle, writer: await handle.createWritable() };
  })());

  return {
    write: async (position, data) => (await open()).writer.write({ type: 'write', position, data }),
    close: async () => (await open()).writer.close(),
    abort: () => {
      opened?.then(async ({ handle, writer }) => {
        await writer.abort();
        if (removeOnAbort) await handle.remove?.();
      }).catch(() => { /* nothing left to clean up */ });
    },
  };
}

/** Never overwrite: rename top-level files and folders that already exist in the chosen folder. */
async function avoidExisting(root, paths) {
  const taken = new Set(paths.map((p) => p[0].toLowerCase()));
  const renamed = new Map();
  for (const [top, isFolder] of new Map(paths.map((p) => [p[0], p.length > 1]))) {
    let name = top;
    for (let n = 1; (name !== top && taken.has(name.toLowerCase())) || await exists(root, name); n++) {
      name = numbered(top, n, isFolder);
    }
    taken.add(name.toLowerCase());
    renamed.set(top, name);
  }
  return paths.map((p) => [renamed.get(p[0]), ...p.slice(1)]);
}

async function exists(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (err) {
    if (err.name === 'NotFoundError') return false;
    if (err.name === 'TypeMismatchError') return true; // it's a folder
    throw err;
  }
}

// ── Downloads ──────────────────────────────────────────────────

function downloadStorage(files, paths) {
  const asZip = files.length > MAX_DOWNLOADS || paths.some((p) => p.length > 1);
  const blobs = [];
  const downloads = [];
  const save = (blob, name) => {
    const url = URL.createObjectURL(blob);
    downloads.push({ name, size: blob.size, url });
    download(url, name);
  };
  return {
    downloads,
    open: (index) => blobSink(files[index].size, (blob) => {
      if (asZip) blobs[index] = blob;
      else save(blob, paths[index][0]);
    }),
    async finish() {
      if (!asZip) return;
      const zip = await buildZip(blobs.map((blob, i) => ({ path: paths[i].join('/'), blob })));
      const tops = new Set(paths.map((p) => p[0]));
      save(zip, `${tops.size === 1 ? paths[0][0] : 'files'}.zip`);
    },
  };
}

/**
 * Turns each finished block into a Blob. The browser can move Blobs out to
 * disk, so a multi-GB file doesn't have to fit in this tab's memory.
 */
function blobSink(size, onDone) {
  let blobs = [];
  const pending = new Map(); // block index → { parts, bytes }

  return {
    write(offset, data) {
      const index = Math.floor(offset / BLOCK_SIZE);
      const blockSize = Math.min(BLOCK_SIZE, size - index * BLOCK_SIZE);
      const block = pending.get(index) || { parts: [], bytes: 0 };
      pending.set(index, block);
      block.parts.push({ offset, data });
      block.bytes += data.byteLength;
      if (block.bytes === blockSize) {
        block.parts.sort((a, b) => a.offset - b.offset);
        blobs[index] = new Blob(block.parts.map((p) => p.data));
        pending.delete(index);
      }
    },
    close() {
      onDone(new Blob(blobs));
      blobs = [];
    },
    abort() {
      blobs = [];
      pending.clear();
    },
  };
}

/** The URL stays valid until the page releases it: big files take a while to copy out. */
function download(url, name) {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ── Paths ──────────────────────────────────────────────────────

/** Turn a path sent by the peer into safe name parts: no "..", no characters disks reject. */
export function cleanPath(path) {
  const parts = String(path).split(/[/\\]/)
    .map((part) => part
      .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
      .replace(/[. ]+$/, '')
      .trim()
      .slice(-200))
    .filter(Boolean)
    .map((part) => (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part) ? `_${part}` : part));
  return parts.length ? parts : ['file'];
}

function uniquePaths(paths) {
  const used = new Set();
  return paths.map((path) => {
    let unique = path;
    for (let n = 1; used.has(unique.join('/').toLowerCase()); n++) {
      unique = [...path.slice(0, -1), numbered(path.at(-1), n)];
    }
    used.add(unique.join('/').toLowerCase());
    return unique;
  });
}

/** "photo.jpg" → "photo (1).jpg" */
function numbered(name, n, isFolder = false) {
  const dot = isFolder ? -1 : name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}
