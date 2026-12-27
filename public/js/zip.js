/**
 * Packs Blobs into an uncompressed .zip Blob without loading them into memory.
 * Uses the zip64 fields where needed, so files and archives over 4 GB work.
 */

const READ_SIZE = 4 * 1024 * 1024;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

async function crc32(blob) {
  let crc = MAX32;
  for (let offset = 0; offset < blob.size; offset += READ_SIZE) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + READ_SIZE).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ MAX32) >>> 0;
}

/** Little-endian record from [byteLength, value] pairs. */
function record(...fields) {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [length]) => sum + length, 0)));
  let at = 0;
  for (const [length, value] of fields) {
    if (length === 2) view.setUint16(at, value, true);
    else if (length === 4) view.setUint32(at, value, true);
    else view.setBigUint64(at, BigInt(value), true);
    at += length;
  }
  return view.buffer;
}

/** entries: [{ path, blob }] */
export async function buildZip(entries, now = new Date()) {
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const UTF8 = 0x0800;

  const body = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;

  for (const { path, blob } of entries) {
    const name = new TextEncoder().encode(path);
    const crc = await crc32(blob);
    const { size } = blob;
    const big = size >= MAX32;
    const far = offset >= MAX32;
    const version = big || far ? 45 : 20;

    const localExtra = big ? record([2, 1], [2, 16], [8, size], [8, size]) : new ArrayBuffer(0);
    const local = record(
      [4, 0x04034b50], [2, version], [2, UTF8], [2, 0], [2, time], [2, date], [4, crc],
      [4, big ? MAX32 : size], [4, big ? MAX32 : size], [2, name.length], [2, localExtra.byteLength]);
    body.push(local, name, localExtra, blob);

    const wide = [...(big ? [[8, size], [8, size]] : []), ...(far ? [[8, offset]] : [])];
    const extra = wide.length ? record([2, 1], [2, wide.length * 8], ...wide) : new ArrayBuffer(0);
    const central = record(
      [4, 0x02014b50], [2, version], [2, version], [2, UTF8], [2, 0], [2, time], [2, date], [4, crc],
      [4, big ? MAX32 : size], [4, big ? MAX32 : size], [2, name.length], [2, extra.byteLength],
      [2, 0], [2, 0], [2, 0], [4, 0], [4, far ? MAX32 : offset]);
    directory.push(central, name, extra);

    offset += local.byteLength + name.length + localExtra.byteLength + size;
    directorySize += central.byteLength + name.length + extra.byteLength;
  }

  const count = entries.length;
  const tail = [];
  if (count >= MAX16 || offset >= MAX32 || directorySize >= MAX32) {
    tail.push(
      record([4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0],
        [8, count], [8, count], [8, directorySize], [8, offset]),
      record([4, 0x07064b50], [4, 0], [8, offset + directorySize], [4, 1]));
  }
  tail.push(record([4, 0x06054b50], [2, 0], [2, 0], [2, Math.min(count, MAX16)], [2, Math.min(count, MAX16)],
    [4, Math.min(directorySize, MAX32)], [4, Math.min(offset, MAX32)], [2, 0]));

  return new Blob([...body, ...directory, ...tail], { type: 'application/zip' });
}
