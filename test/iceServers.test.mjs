import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_METERED_API_KEY = 'test-key';

const RELAYS = [
  { urls: 'stun:relay.test:80' },
  { urls: 'turn:relay.test:80' },
  { urls: 'turn:relay.test:80?transport=tcp' },
  { urls: 'turn:relay.test:443' },
  { urls: 'turns:relay.test:443?transport=tcp' },
];
const urls = servers => servers.map(s => s.urls);
const STUN = ['stun:stun.l.google.com:19302'];
const WITH_RELAYS = [...STUN, 'turn:relay.test:80', 'turns:relay.test:443?transport=tcp', 'turn:relay.test:80?transport=tcp'];
const settle = () => new Promise(resolve => setImmediate(resolve));

/** A fresh copy of the module with its own cache, and a relay service we control. */
let copies = 0;
async function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const calls = [];
  t.mock.method(globalThis, 'fetch', (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
    calls.push({ answer: () => resolve(Response.json(RELAYS)), refuse: () => resolve(new Response('', { status: 500 })) });
  }));
  const { fetchIceServers } = await import(`../src/lib/iceServers.ts?copy=${++copies}`);
  return { fetchIceServers, calls, tick: async ms => { t.mock.timers.tick(ms); await settle(); } };
}
const never = () => assert.fail('nothing was late');

test('relays that answer in time are used, one per transport, and remembered', async t => {
  const { fetchIceServers, calls } = await setup(t);
  const first = fetchIceServers(never);
  calls[0].answer();
  const servers = await first;
  assert.deepEqual(urls(servers), WITH_RELAYS);
  assert.equal(await fetchIceServers(never), servers);
  assert.equal(calls.length, 1);
});

test('a slow list does not hold up connecting, and is handed over when it arrives', async t => {
  const { fetchIceServers, calls, tick } = await setup(t);
  const late = [];
  const first = fetchIceServers(servers => late.push(servers));
  await tick(5_000);
  assert.deepEqual(urls(await first), STUN);

  await tick(6_000);
  assert.equal(late.length, 0);
  calls[0].answer();
  await settle();
  assert.deepEqual(late.map(urls), [WITH_RELAYS]);
  assert.equal(await fetchIceServers(never), late[0]);
});

test('attempts made while the list is on its way share one request', async t => {
  const { fetchIceServers, calls, tick } = await setup(t);
  const late = [];
  const first = fetchIceServers(servers => late.push(servers));
  await tick(5_000);
  await first;
  const second = fetchIceServers(never);
  calls[0].answer();
  assert.equal(await second, late[0]);
  assert.equal(calls.length, 1);
});

test('a refused or hanging request falls back to STUN, and the next attempt asks again', async t => {
  const { fetchIceServers, calls, tick } = await setup(t);
  const refused = fetchIceServers(never);
  calls[0].refuse();
  assert.deepEqual(urls(await refused), STUN);

  const hanging = fetchIceServers(never);
  await tick(5_000);
  assert.deepEqual(urls(await hanging), STUN);
  await tick(25_000);

  const third = fetchIceServers(never);
  assert.equal(calls.length, 3);
  calls[2].answer();
  assert.deepEqual(urls(await third), WITH_RELAYS);
});
