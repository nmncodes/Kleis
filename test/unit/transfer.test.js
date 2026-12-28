// The transfer protocol, run over fake data channels instead of WebRTC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { sendFiles, createReceiver, ConnectionLostError, TransferStoppedError } from '../../public/js/transfer.js';
import { generateKey } from '../../public/js/crypto.js';

const MB = 1024 * 1024;

/** Delivers messages to its other end in order, each after a random short delay. */
class FakeChannel extends EventTarget {
  readyState = 'connecting';
  bufferedAmount = 0;
  sentBytes = 0; // file data only
  #queue = Promise.resolve();

  send(data) {
    if (this.readyState !== 'open') throw new DOMException('not open', 'InvalidStateError');
    if (typeof data !== 'string') this.sentBytes += data.byteLength;
    this.#queue = this.#queue
      .then(() => (Math.random() < 0.2 ? new Promise((r) => { setTimeout(r, 1); }) : null))
      .then(() => { if (this.readyState === 'open') this.other.onmessage?.({ data: this.tamper?.(data) ?? data }); });
  }

  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  close() {
    for (const end of [this, this.other]) {
      if (end.readyState === 'closed') continue;
      end.readyState = 'closed';
      end.dispatchEvent(new Event('close'));
    }
  }
}

function makeLanes(count) {
  return Array.from({ length: count }, () => {
    const [a, b] = [new FakeChannel(), new FakeChannel()];
    a.other = b;
    b.other = a;
    return a;
  });
}

const makeFile = (name, size) => new File([randomBytes(size)], name);

/** Keeps received files in memory, so tests can compare them. */
function memoryStorage(files, { beforeWrite } = {}) {
  const contents = files.map((f) => Buffer.alloc(f.size));
  return {
    contents,
    open: (i) => ({
      write: async (offset, data) => { await beforeWrite?.(); contents[i].set(new Uint8Array(data), offset); },
      close: async () => {},
      abort: () => {},
    }),
    finish: async () => {},
  };
}

function setUp(files, { storageOptions, accept = true, ...receiverOptions } = {}) {
  const state = { errors: [], received: 0, completed: false, storage: null };
  state.receiver = createReceiver({
    onOffer: async (offered) => {
      if (!accept) return null;
      state.storage = memoryStorage(offered, storageOptions);
      return state.storage;
    },
    onProgress: (bytes) => { state.received = bytes; state.onProgress?.(bytes); },
    onComplete: () => { state.completed = true; },
    onError: (err) => state.errors.push(err),
    ...receiverOptions,
  });
  /** One connection attempt; call again with the same options to resume. */
  state.connect = (options, laneCount = 4) => {
    const lanes = makeLanes(laneCount);
    state.receiver.attach();
    lanes.forEach((lane, i) => state.receiver.addChannel(lane.other, i === 0));
    const done = sendFiles(files, lanes, { transferId: 'test', ...options });
    lanes.forEach((lane) => { lane.other.open(); lane.open(); });
    return { lanes, done };
  };
  return state;
}

async function assertIdentical(files, storage) {
  for (const [i, file] of files.entries()) {
    assert.ok(Buffer.from(await file.arrayBuffer()).equals(storage.contents[i]), `${file.name} differs`);
  }
}

test('files of awkward sizes arrive identical over several lanes', async () => {
  const files = [makeFile('a', 5 * MB + 1), makeFile('empty', 0), makeFile('b', 1), makeFile('c', 4 * MB), makeFile('d', 65_536)];
  const t = setUp(files);
  await t.connect({ key: await generateKey() }).done;
  assert.ok(t.completed);
  await assertIdentical(files, t.storage);
});

test('works without Web Crypto, relying on the encryption of the channel itself', async () => {
  const files = [makeFile('a', MB + 7)];
  const t = setUp(files);
  await t.connect({ key: null }).done;
  await assertIdentical(files, t.storage);
});

test('after a lost connection only the missing data is sent', async () => {
  const files = [makeFile('a', 9 * MB), makeFile('b', 3 * MB)];
  const total = 12 * MB;
  const options = { key: await generateKey() };
  const t = setUp(files);

  const first = t.connect(options);
  t.onProgress = (bytes) => { if (bytes > 5 * MB) first.lanes[2].close(); };
  await assert.rejects(first.done, ConnectionLostError);
  t.onProgress = null;
  first.lanes.forEach((lane) => lane.close());

  const second = t.connect(options);
  await second.done;
  await assertIdentical(files, t.storage);
  const resent = second.lanes.reduce((sum, lane) => sum + lane.sentBytes, 0);
  assert.ok(resent < total - 4 * MB, `sent ${resent} of ${total} bytes again`);
});

test('a send on a channel that just closed counts as a lost connection, not a failure', async () => {
  const t = setUp([makeFile('a', 2 * MB)]);
  const { lanes, done } = t.connect({ key: null });
  lanes[1].send = () => { throw new DOMException('not open', 'InvalidStateError'); };
  await assert.rejects(done, ConnectionLostError);
  assert.deepEqual(t.errors, []); // the receiver keeps waiting for us to come back
});

test('a chunk changed on the way is rejected', async () => {
  const t = setUp([makeFile('a', MB)]);
  const { lanes, done } = t.connect({ key: await generateKey() });
  lanes[1].tamper = (data) => { new Uint8Array(data)[100] ^= 1; return data; };
  await assert.rejects(done, /Decryption failed/);
  assert.match(t.errors[0].message, /Decryption failed/);
  assert.equal(t.completed, false);
});

test('the sender never gets more than 64 MB ahead of a slow disk', async () => {
  const files = [new File([new Uint8Array(80 * MB)], 'big')];
  let release;
  const diskReady = new Promise((r) => { release = r; });
  const t = setUp(files, { storageOptions: { beforeWrite: () => diskReady } });
  const { lanes, done } = t.connect({ key: null });

  const sent = () => lanes.reduce((sum, lane) => sum + lane.sentBytes, 0);
  let before = -1;
  while (sent() !== before || before === 0) { before = sent(); await new Promise((r) => { setTimeout(r, 100); }); }
  assert.ok(sent() > 60 * MB && sent() < 65 * MB, `${sent() / MB} MB sent`);

  release();
  await done;
  assert.ok(t.completed);
});

test('pausing stops the data until continued', async () => {
  const files = [makeFile('a', 3 * MB)];
  const t = setUp(files);
  const { lanes, done } = t.connect({ key: null, paused: true });
  await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(lanes.reduce((sum, lane) => sum + lane.sentBytes, 0), 0);
  t.receiver.setPaused(false);
  await done;
  await assertIdentical(files, t.storage);
});

test('declining tells the sender', async () => {
  const t = setUp([makeFile('a', 10)], { accept: false });
  await assert.rejects(t.connect({ key: null }).done, (err) => err instanceof TransferStoppedError && /declined/.test(err.message));
});

test('cancelling on the sending side reaches the receiver', async () => {
  const t = setUp([makeFile('a', 4 * MB)]);
  const abort = new AbortController();
  const { done } = t.connect({ key: null, paused: true, signal: abort.signal });
  await new Promise((r) => { setTimeout(r, 20); });
  abort.abort(new TransferStoppedError('You cancelled'));
  await assert.rejects(done, /You cancelled/);
  await new Promise((r) => { setTimeout(r, 20); });
  assert.match(t.errors[0].message, /sender cancelled/);
});
