import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { RoomManager } from '../../src/rooms.js';
import { createSignaling } from '../../src/signaling.js';
import { createIceServers } from '../../src/ice.js';
import { initDb } from '../../src/db.js';

const socket = () => ({ readyState: 1, sent: [], send(m) { this.sent.push(JSON.parse(m)); }, close() { this.readyState = 3; } });

function makeRooms(t, options = {}) {
  const rooms = new RoomManager(options);
  t.after(() => { [...rooms.rooms.keys()].forEach((code) => rooms.destroy(code)); rooms.dispose(); });
  return rooms;
}

test('a room takes one receiver, unless it allows several', (t) => {
  const rooms = makeRooms(t);
  const { room } = rooms.create('ip');
  const { seat } = rooms.join(room.code.toLowerCase());
  seat.ws = socket();
  assert.equal(rooms.join(room.code).error, 'Room is full');

  const group = rooms.create('ip', null, true).room;
  for (let i = 0; i < 8; i++) rooms.join(group.code).seat.ws = socket();
  assert.equal(rooms.join(group.code).error, 'Room is full');
});

test('a password is needed when the sender set one', (t) => {
  const rooms = makeRooms(t);
  const { room } = rooms.create('ip', 'secret');
  assert.equal(rooms.join(room.code).error, 'Password required');
  assert.equal(rooms.join(room.code, 'wrong').error, 'Wrong password');
  assert.ok(rooms.join(room.code, 'secret').seat);
});

test('only the secret token gets a dropped seat back', (t) => {
  const rooms = makeRooms(t);
  const { room } = rooms.create('ip');
  const { seat } = rooms.join(room.code);
  rooms.holdSeat(room, seat);
  assert.equal(rooms.resume(room.code, 'guess'), null);
  assert.equal(rooms.resume(room.code, seat.token).seat, seat);
});

test('a room ends when its sender leaves, and everyone hears about it', (t) => {
  const rooms = makeRooms(t);
  const { room } = rooms.create('ip');
  const { seat } = rooms.join(room.code);
  seat.ws = socket();
  rooms.removeSeat(room, room.sender, 'left');
  assert.equal(seat.ws.sent.at(-1).type, 'peer-gone');
  assert.equal(rooms.join(room.code).error, 'Room not found');
});

test('rooms are limited per visitor', (t) => {
  const rooms = makeRooms(t, { maxPerIp: 2 });
  rooms.create('a');
  rooms.create('a');
  assert.match(rooms.create('a').error, /Too many/);
  assert.ok(rooms.create('b').room);
});

test('the server passes the handshake between the right two people and logs the result', async (t) => {
  const http = createServer().listen(0);
  await once(http, 'listening');
  const rooms = makeRooms(t);
  const db = initDb(':memory:');
  const wss = createSignaling(http, rooms, db);
  t.after(() => { wss.clients.forEach((c) => c.terminate()); wss.close(); http.close(); db.close(); });

  const connect = async () => {
    const ws = new WebSocket(`ws://localhost:${http.address().port}/ws`);
    const inbox = [];
    let wake = () => {};
    ws.on('message', (m) => { inbox.push(JSON.parse(m)); wake(); });
    await once(ws, 'open');
    return {
      send: (m) => ws.send(JSON.stringify(m)),
      next: async (type) => {
        for (;;) {
          const i = inbox.findIndex((m) => m.type === type);
          if (i >= 0) return inbox.splice(i, 1)[0];
          await new Promise((r) => { wake = r; });
        }
      },
    };
  };
  const [sender, receiver, stranger] = await Promise.all([connect(), connect(), connect()]);

  stranger.send({ type: 'offer', peer: 'x' });
  assert.equal((await stranger.next('error')).message, 'Not in a room');

  sender.send({ type: 'create' });
  const { code } = await sender.next('room-created');
  receiver.send({ type: 'join', code });
  await receiver.next('room-joined');
  const { peer } = await sender.next('peer-joined');

  sender.send({ type: 'offer', peer, sdp: 'hello' });
  assert.equal((await receiver.next('offer')).sdp, 'hello');
  receiver.send({ type: 'answer', sdp: 'hi' });
  assert.deepEqual(await sender.next('answer'), { type: 'answer', sdp: 'hi', peer });

  sender.send({ type: 'transfer-start', peer, fileSize: 1000, fileCount: 2 });
  sender.send({ type: 'transfer-complete', peer, durationMs: 10, speedBps: 100_000, fileCount: 2, totalBytes: 1000 });
  sender.send({ type: 'ping' });
  await sender.next('pong');
  const row = db.prepare('SELECT * FROM transfers').get();
  assert.equal(row.status, 'completed');
  assert.equal(row.total_bytes, 1000);
  assert.deepEqual([row.file_name, row.sender_ip, row.receiver_ip], ['', null, null]); // as the site promises
});

test('relay credentials come from Cloudflare, are reused, and are optional', async (t) => {
  assert.ok((await createIceServers({})()).every((s) => s.urls.startsWith('stun:')));

  const iceServers = [{ urls: ['turn:relay:3478', 'turn:relay:53?transport=udp'], username: 'u', credential: 'c' }];
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ iceServers }));
  const get = createIceServers({ CLOUDFLARE_TURN_KEY_ID: 'id', CLOUDFLARE_TURN_API_TOKEN: 'token' });
  await Promise.all([get(), get()]);
  assert.deepEqual((await get()).at(-1).urls, ['turn:relay:3478']); // browsers refuse port 53
  assert.equal(fetch.mock.callCount(), 1);
});

test('without an answer from Cloudflare, direct connections still work', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 500 }));
  const servers = await createIceServers({ CLOUDFLARE_TURN_KEY_ID: 'id', CLOUDFLARE_TURN_API_TOKEN: 'token' })();
  assert.ok(servers.length > 0 && servers.every((s) => s.urls.startsWith('stun:')));
});
