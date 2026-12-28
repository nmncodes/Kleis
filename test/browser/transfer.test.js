// Two people in real Chrome, sending real files over real WebRTC connections.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { startChrome, startServer, tempFolder } from './chrome.js';

const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const PERCENT = `parseInt(document.querySelector('#progress-text').textContent)`;
const ASKING = `document.querySelector('#ask').open`;

describe('in Chrome', { concurrency: 3, timeout: 120_000 }, () => {
  let folder;
  let server;
  let chrome;

  before(async () => {
    folder = tempFolder();
    server = await startServer(folder.path);
    chrome = await startChrome(folder.path);
  });
  after(async () => {
    await chrome?.stop();
    server?.stop();
    folder.cleanup();
  });

  function makeFile(name, size) {
    const path = join(folder.path, name);
    writeFileSync(path, randomBytes(size));
    return path;
  }

  /** A sender and a receiver in one room, both closed when the test ends. */
  async function meet(t, { senderScript, receiverScript } = {}) {
    const sender = await chrome.open(server.url, senderScript);
    t.after(() => sender.close());
    await sender.click('#btn-send');
    await sender.view('send-wait');
    const code = await sender.run(`document.querySelector('#room-code').textContent`);
    const receiver = await chrome.open(`${server.url}/#${code}`, receiverScript);
    t.after(() => receiver.close());
    await receiver.click('#btn-join');
    await Promise.all([receiver.view('receive-wait'), sender.view('send-file')]);
    return { sender, receiver };
  }

  async function offer({ sender, receiver }, files) {
    await sender.choose(files);
    await receiver.view('offer', 60_000);
  }

  async function assertArrived({ sender, receiver }, files) {
    await Promise.all([sender.view('done', 60_000), receiver.view('done', 60_000)]);
    const names = await receiver.downloaded(files.length);
    assert.deepEqual(names.sort(), files.map((f) => basename(f)).sort());
    for (const file of files) assert.equal(hash(join(receiver.downloads, basename(file))), hash(file), basename(file));
    assert.deepEqual([...sender.errors, ...receiver.errors], []);
  }

  test('files arrive identical, even an empty one', async (t) => {
    const people = await meet(t);
    const files = [makeFile('one.bin', 3_000_001), makeFile('two.bin', 70_000), makeFile('empty.txt', 0)];
    await offer(people, files);
    await people.receiver.click('#btn-accept');
    await assertArrived(people, files);
  });

  test('a transfer survives losing its connection twice', async (t) => {
    const people = await meet(t);
    const files = [makeFile('drops.bin', 30_000_000)];
    await offer(people, files);
    await people.receiver.click('#btn-accept');
    for (const percent of [5, 50]) {
      await people.receiver.until(`${PERCENT} >= ${percent}`);
      await people.receiver.run('connections.forEach((c) => c.close())');
    }
    await assertArrived(people, files);
  });

  test('a failed first connection is tried again', async (t) => {
    const people = await meet(t, {
      receiverScript: `const original = RTCPeerConnection.prototype.setRemoteDescription;
        RTCPeerConnection.prototype.setRemoteDescription = function (sdp) {
          return connections.indexOf(this) < 8 ? new Promise(() => {}) : original.call(this, sdp);
        };`,
    });
    const files = [makeFile('retry.bin', 500_000)];
    await offer(people, files);
    await people.receiver.click('#btn-accept');
    await assertArrived(people, files);
  });

  test('works on a plain http address, where browsers have no Web Crypto', async (t) => {
    const people = await meet(t, { receiverScript: `Object.defineProperty(crypto, 'subtle', { value: undefined });` });
    const files = [makeFile('plain.bin', 500_000)];
    await offer(people, files);
    await people.receiver.click('#btn-accept');
    await assertArrived(people, files);
  });

  test('many files arrive as one zip, because Chrome drops downloads after the tenth', async (t) => {
    const people = await meet(t);
    await offer(people, Array.from({ length: 12 }, (_, i) => makeFile(`many-${i}.bin`, 5000)));
    await people.receiver.click('#btn-accept');
    await people.receiver.view('done');
    assert.deepEqual(await people.receiver.downloaded(1), ['files.zip']);
  });

  test('the sender hears about a declined offer', async (t) => {
    const people = await meet(t);
    await offer(people, [makeFile('declined.bin', 1000)]);
    await people.receiver.click('#btn-decline');
    await people.sender.view('error');
    assert.match(await people.sender.screen(), /declined/);
  });

  test('leaving mid-transfer asks first, for Home and for the Back button', async (t) => {
    const { sender, receiver } = await meet(t);
    await offer({ sender, receiver }, [makeFile('leave.bin', 1000)]);

    await sender.click('#btn-home');
    await sender.until(ASKING);
    await sender.click('#ask-no');
    await sender.view('transfer');

    await sender.run('history.back()');
    await sender.until(ASKING);
    await sender.click('#ask-yes');
    await sender.view('pick');
    await receiver.view('error');
    assert.match(await receiver.screen(), /cancelled/);
  });
});
