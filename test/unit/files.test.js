import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { buildZip } from '../../public/js/zip.js';
import { cleanPath } from '../../public/js/storage.js';
import { routeTo } from '../../public/js/rtc.js';

test('a zip holds every file with its path, contents and checksum', async () => {
  const entries = [
    { path: 'photos/cat.txt', blob: new Blob(['meow']) },
    { path: 'naïve – ünï.txt', blob: new Blob(['x'.repeat(100_000)]) },
    { path: 'empty', blob: new Blob([]) },
  ];
  const zip = Buffer.from(await (await buildZip(entries)).arrayBuffer());

  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  assert.equal(zip.readUInt16LE(end + 10), entries.length);
  let at = zip.readUInt32LE(end + 16);
  for (const { path, blob } of entries) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const nameLength = zip.readUInt16LE(at + 28);
    assert.equal(zip.toString('utf8', at + 46, at + 46 + nameLength), path);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = Buffer.from(await blob.arrayBuffer());
    assert.ok(zip.subarray(start, start + blob.size).equals(data));
    assert.equal(zip.readUInt32LE(at + 16), crc32(data));
    at += 46 + nameLength + zip.readUInt16LE(at + 30);
  }
});

test('paths from the sender can never leave the chosen folder', () => {
  assert.deepEqual(cleanPath('../../etc/passwd'), ['etc', 'passwd']);
  assert.deepEqual(cleanPath('..\\..\\Windows\\x.dll'), ['Windows', 'x.dll']);
  assert.deepEqual(cleanPath('/'), ['file']);
  assert.deepEqual(cleanPath('a<b>:c?.txt'), ['a_b__c_.txt']);
  assert.deepEqual(cleanPath('CON.txt'), ['_CON.txt']); // reserved by Windows
});

test('tells the same network from the internet', () => {
  assert.equal(routeTo('192.168.1.5', []), 'local');
  assert.equal(routeTo('203.0.113.9', ['198.51.100.7']), 'internet');
  assert.equal(routeTo('2001:db8:1:2::9', ['2001:db8:1:2:aaaa::1']), 'local');
  assert.equal(routeTo('abc.local', []), 'direct');
});
