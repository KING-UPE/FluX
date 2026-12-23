const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { io } = require('socket.io-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const freePort = () => new Promise(resolve => {
  const probe = net.createServer().listen(0, () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

/** Runs a real server process, so a crash shows up as a crash. */
async function startServer(t, { port, env } = {}) {
  port ??= await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), '--port', String(port)], {
    env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const server = { port, exited: false, stop: () => new Promise(r => { child.once('exit', r); child.kill(); }) };
  child.on('exit', () => { server.exited = true; });
  t.after(() => child.kill());
  await new Promise(resolve => child.stdout.once('data', resolve));
  return server;
}

/** A device: records what it is told and can wait for the next event of a kind. */
async function device(t, server, { ip = '198.51.100.1', secret, join = {} } = {}) {
  const socket = io(`http://127.0.0.1:${server.port}`, {
    transports: ['websocket'], reconnection: false, forceNew: true,
    extraHeaders: ip ? { 'x-forwarded-for': ip } : {},
  });
  t.after(() => socket.close());
  const events = [];
  socket.onAny((name, data) => events.push({ name, data }));
  const next = async (name, ms = 2000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) {
      const index = events.findIndex(e => e.name === name);
      if (index >= 0) return events.splice(index, 1)[0].data;
    }
    throw new Error(`no ${name} event`);
  };
  const never = async (name, ms = 250) => {
    await sleep(ms);
    assert.equal(events.some(e => e.name === name), false, `unexpected ${name}`);
  };
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
  const enter = (extra = {}) => socket.emit('join_room', { deviceName: 'Test', deviceType: 'phone', clientSecret: secret, ...extra });
  const self = { socket, next, never, enter };
  if (join) { enter(join); self.room = await next('room_info'); self.others = await next('existing_users'); }
  return self;
}

const secretOf = name => `${name}-secret-0123456789`;

describe('signaling server', { concurrency: true }, () => {
  test('survives malformed packets', async t => {
    const server = await startServer(t);
    const a = await device(t, server, { join: null });
    for (const event of ['join_room', 'rescan', 'webrtc_offer', 'webrtc_answer', 'ice_candidate']) {
      for (const payload of [null, undefined, 7, 'x', [], { to: {} }, { to: '__proto__', offer: 1 }]) a.socket.emit(event, payload);
    }
    await sleep(200);
    assert.equal(server.exited, false);
    const health = await fetch(`http://127.0.0.1:${server.port}/health`);
    assert.equal((await health.json()).status, 'ok');
  });

  test('puts devices on the same network in one room, and others elsewhere', async t => {
    const server = await startServer(t);
    const a = await device(t, server, { ip: '203.0.113.5' });
    const mapped = await device(t, server, { ip: '::ffff:203.0.113.5, 10.0.0.1' });
    const other = await device(t, server, { ip: '203.0.113.6' });
    assert.equal(mapped.room.pin, a.room.pin);
    assert.equal(mapped.others.length, 1);
    assert.notEqual(other.room.pin, a.room.pin);

    const v6 = await device(t, server, { ip: '2001:db8:0:1::1' });
    const sameHome = await device(t, server, { ip: '2001:db8:0:1:aaaa:bbbb:cccc:dddd' });
    const neighbour = await device(t, server, { ip: '2001:db8:0:2::1' });
    assert.equal(sameHome.room.pin, v6.room.pin);
    assert.notEqual(neighbour.room.pin, v6.room.pin);
  });

  test('joins another network by code and reports unknown codes', async t => {
    const server = await startServer(t);
    const host = await device(t, server, { ip: '203.0.113.5' });
    const guest = await device(t, server, { ip: '198.51.100.7', join: { roomCode: host.room.pin } });
    assert.equal(guest.room.pin, host.room.pin);
    assert.equal(guest.room.network, false);

    const unknown = host.room.pin === '11111' ? '22222' : '11111';
    guest.enter({ roomCode: unknown });
    assert.deepEqual(await guest.next('room_error'), { reason: 'not_found', roomCode: unknown });
    await guest.never('room_info'); // stays where it was
    await host.never('user_left');
  });

  test('limits guessing of codes', async t => {
    const server = await startServer(t);
    const a = await device(t, server, { ip: '203.0.113.9' });
    const unknown = a.room.pin === '11111' ? '22222' : '11111';
    for (let i = 0; i < 21; i++) a.enter({ roomCode: unknown });
    const reasons = [];
    for (let i = 0; i < 21; i++) reasons.push((await a.next('room_error')).reason);
    assert.equal(reasons[19], 'not_found');
    assert.equal(reasons[20], 'too_many_attempts');
  });

  test('private rooms stay out of automatic discovery', async t => {
    const server = await startServer(t);
    const a = await device(t, server);
    const b = await device(t, server, { join: { mode: 'private' } });
    assert.notEqual(b.room.pin, a.room.pin);
    assert.equal(b.room.network, false);
    await a.never('user_joined');
  });

  test('a short drop keeps the id and is not announced as leaving', async t => {
    const server = await startServer(t, { env: { FLUX_GRACE_MS: '1500' } });
    const a = await device(t, server);
    const b = await device(t, server, { secret: secretOf('b') });
    await a.next('user_joined');
    b.socket.io.engine.close(); // network loss: no goodbye
    await a.never('user_left', 300);
    const back = await device(t, server, { secret: secretOf('b'), join: { roomCode: b.room.pin, resume: true } });
    assert.equal(back.room.selfId, b.room.selfId);
    await a.never('user_left', 1600);

    back.socket.io.engine.close();
    assert.equal(await a.next('user_left', 2500), b.room.selfId);
  });

  test('closing the page is announced at once', async t => {
    const server = await startServer(t);
    const a = await device(t, server);
    const b = await device(t, server, { secret: secretOf('b') });
    b.socket.disconnect();
    assert.equal(await a.next('user_left', 1000), b.room.selfId);
  });

  test('a restarted server rebuilds the room under the same code', async t => {
    const server = await startServer(t);
    const host = await device(t, server, { ip: '203.0.113.5', secret: secretOf('host'), join: { mode: 'network' } });
    const { pin, selfId } = host.room;
    await server.stop();
    const again = await startServer(t, { port: server.port });

    // The guest from another network returns first, then the host, then a newcomer.
    const guest = await device(t, again, { ip: '198.51.100.7', join: { mode: 'code', roomCode: pin, resume: true } });
    const back = await device(t, again, { ip: '203.0.113.5', secret: secretOf('host'), join: { mode: 'network', roomCode: pin, resume: true } });
    assert.equal(guest.room.pin, pin);
    assert.equal(back.room.pin, pin);
    assert.equal(back.room.selfId, selfId);
    assert.equal(back.others.length, 1);
    const newcomer = await device(t, again, { ip: '203.0.113.5' });
    assert.equal(newcomer.room.pin, pin);
  });

  test('relays signals inside a room only', async t => {
    const server = await startServer(t);
    const a = await device(t, server, { ip: '203.0.113.5' });
    const b = await device(t, server, { ip: '203.0.113.5' });
    const stranger = await device(t, server, { ip: '198.51.100.7' });
    a.socket.emit('webrtc_offer', { to: b.room.selfId, offer: { sdp: 'x' } });
    assert.deepEqual(await b.next('webrtc_offer'), { offer: { sdp: 'x' }, sender: a.room.selfId });
    stranger.socket.emit('webrtc_offer', { to: b.room.selfId, offer: { sdp: 'y' } });
    await b.never('webrtc_offer');
  });
});
