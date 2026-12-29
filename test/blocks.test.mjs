import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACK_EVERY, BLOCK_SIZE, BlockOrder, BlockSender, WINDOW, packBlock, unpackBlock } from '../src/lib/blocks.ts';

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const block = n => new Uint8Array([n >> 8, n & 255]);
const numbers = path => path.sent.map(frame => unpackBlock(frame).seq);

/** A connection that keeps what it is given, until the test delivers it. */
function path({ room = Infinity } = {}) {
  const p = { sent: [], room, open: true, isOpen: () => p.open, hasRoom: () => p.open && p.sent.length < p.room, send: frame => p.sent.push(frame) };
  return p;
}

function setup(t, main = path()) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const sender = new BlockSender(main);
  t.after(() => sender.stop());
  const reads = [];
  const send = n => sender.send(block(n), async () => { reads.push(n); return block(n); });
  return { sender, main, reads, send, tick: async ms => { t.mock.timers.tick(ms); await settle(); } };
}

test('a block survives packing', () => {
  const { seq, data } = unpackBlock(packBlock(70_000, new Uint8Array([1, 2, 3])));
  assert.equal(seq, 70_000);
  assert.deepEqual([...data], [1, 2, 3]);
  assert.throws(() => unpackBlock(new ArrayBuffer(3)), /damaged/);
  assert.ok(BLOCK_SIZE + 4 <= 256 * 1024, 'fits in one message');
});

test('blocks come out in order and once, whatever order they arrive in', () => {
  const order = new BlockOrder();
  const out = [2, 0, 0, 3, 1, 2, 5, 4].flatMap(n => order.take(n, `b${n}`).map(r => r.item));
  assert.deepEqual(out, ['b0', 'b1', 'b2', 'b3', 'b4', 'b5']);
  assert.equal(order.complete, 5);
});

test('a block number that cannot be right is refused', () => {
  assert.throws(() => new BlockOrder().take(WINDOW * 2, 'x'), /not expected/);
});

test('the main connection carries the data until a lane opens, and lanes then share it', async t => {
  const { sender, main, send } = setup(t);
  await sender.room(); send(0);
  const lanes = [path(), path()];
  lanes.forEach(l => sender.addLane(l));
  for (let n = 1; n <= 4; n++) { await sender.room(); send(n); }
  assert.deepEqual(numbers(main), [0]);
  assert.deepEqual(lanes.map(l => l.sent.length), [2, 2]);
});

test('a full lane is skipped, and sending waits when all of them are full', async t => {
  const { sender, main, send } = setup(t);
  const [a, b] = [path({ room: 1 }), path({ room: 2 })];
  sender.addLane(a); sender.addLane(b);
  for (let n = 0; n < 3; n++) { await sender.room(); send(n); }
  assert.deepEqual([a.sent.length, b.sent.length, main.sent.length], [1, 2, 0]);

  let free = false;
  sender.room().then(() => { free = true; });
  await settle();
  assert.equal(free, false);
  a.room = 2; sender.notify(); await settle();
  assert.equal(free, true);
});

test('blocks of a lane that closes go out again over the others', async t => {
  const { sender, reads, send } = setup(t);
  const [a, b] = [path(), path()];
  sender.addLane(a); sender.addLane(b);
  for (let n = 0; n < 4; n++) { await sender.room(); send(n); }
  const lost = numbers(a);
  a.open = false; sender.removeLane(a);
  await sender.room();
  assert.deepEqual(reads, lost);
  assert.deepEqual(numbers(b).sort(), [0, 1, 2, 3]);
});

test('with every lane gone the main connection finishes the job', async t => {
  const { sender, main, send } = setup(t);
  const a = path();
  sender.addLane(a);
  await sender.room(); send(0);
  a.open = false; sender.removeLane(a);
  await sender.room(); send(1);
  assert.deepEqual(numbers(main), [0, 1]);
});

test('a lane that stalls is left out until it delivers again', async t => {
  const { sender, reads, send, tick } = setup(t);
  const [slow, quick] = [path(), path()];
  sender.addLane(slow); sender.addLane(quick);
  await sender.room(); send(0);
  await sender.room(); send(1);
  const [stuck] = numbers(slow);
  sender.delivered(quick, 1);
  await tick(2_250);
  await sender.room();
  assert.deepEqual(reads, [stuck]);
  assert.ok(numbers(quick).includes(stuck), 'sent again over the quick lane');
  for (const n of [2, 3]) { await sender.room(); send(n); }
  assert.equal(slow.sent.length, 1, 'new blocks avoid the stalled lane');

  sender.delivered(slow, 1); sender.delivered(quick, 4);
  for (const n of [4, 5]) { await sender.room(); send(n); }
  assert.equal(slow.sent.length, 2, 'used again once it delivers');
});

test('lanes that all swallow their data leave the job to the main connection', async t => {
  const { sender, main, send, tick } = setup(t);
  [path({ room: 2 }), path({ room: 2 }), path({ room: 2 })].forEach(l => sender.addLane(l));
  for (let n = 0; n < 6; n++) { await sender.room(); send(n); }
  let free = false;
  sender.room().then(() => { free = true; });
  await tick(1_000);
  assert.deepEqual([free, main.sent.length], [false, 0]);
  await tick(1_250);
  assert.equal(free, true);
  assert.deepEqual(numbers(main), [0, 1, 2, 3, 4, 5]);
  send(6); await tick(20_000);
  await sender.room(); send(7);
  assert.deepEqual(numbers(main).slice(6), [6, 7], 'and stay out of it');
});

test('at the end, idle lanes repeat what a slower one still carries, once', async t => {
  const { sender, reads, send, tick } = setup(t);
  const [slow, quick] = [path(), path()];
  sender.addLane(slow); sender.addLane(quick);
  await sender.room(); send(0);
  await sender.room(); send(1);
  const [late] = numbers(slow);
  sender.delivered(quick, 1);
  const done = sender.settled();
  await settle();
  assert.deepEqual(reads, late === 0 ? [0] : reads);
  await tick(500);
  assert.ok(reads.length <= 2, 'not over and over');
  sender.confirm(1);
  await done;
});

test('a slow disk on the other side is not mistaken for a stalled lane', async t => {
  const { sender, reads, send, tick } = setup(t);
  sender.addLane(path()); sender.addLane(path());
  for (let n = 0; n < 4; n++) { await sender.room(); send(n); }
  sender.confirm(-1, 3); // everything arrived, nothing saved yet
  await tick(10_000);
  await sender.room();
  assert.deepEqual(reads, []);
});

test('the sender never runs more than one window ahead', async t => {
  const { sender, send } = setup(t);
  sender.addLane(path());
  for (let n = 0; n < WINDOW; n++) { await sender.room(); send(n); }
  let free = false;
  sender.room().then(() => { free = true; });
  await settle();
  assert.equal(free, false);
  sender.confirm(ACK_EVERY); await settle();
  assert.equal(free, true);
});

test('control messages respect the window too', async t => {
  const { sender } = setup(t);
  for (let n = 0; n < WINDOW; n++) assert.equal(await sender.takeControlNumber(), n);
  let number = null;
  sender.takeControlNumber().then(n => { number = n; });
  await settle();
  assert.equal(number, null);
  sender.confirm(0); await settle();
  assert.equal(number, WINDOW);
});

test('progress counts confirmed data only, and nonsense confirmations are ignored', async t => {
  const { sender, send } = setup(t);
  await sender.takeControlNumber();
  await sender.room(); send(1);
  await sender.room(); send(2);
  assert.equal(sender.confirmedBytes, 0);
  sender.confirm(1);
  assert.equal(sender.confirmedBytes, 2);
  sender.confirm(99); sender.confirm(NaN); sender.confirm(0);
  assert.equal(sender.confirmedBytes, 2);
});

test('stopping releases everyone who waits', async t => {
  const { sender, send } = setup(t, path({ room: 1 }));
  await sender.room(); send(0);
  const waiting = [sender.room(), sender.settled()];
  sender.stop();
  await Promise.all(waiting);
});

test('a file crosses shaky connections intact', async () => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const order = new BlockOrder();
  const out = [];
  let sender;
  /** Delivers late and out of order; some lanes die on the way. */
  const link = life => {
    const l = { open: true, queue: 0, isOpen: () => l.open, hasRoom: () => l.open && l.queue < 4, send: frame => {
      l.queue++;
      if (--life === 0) { l.open = false; setImmediate(() => sender.removeLane(l)); }
      setTimeout(() => {
        l.queue--;
        if (!l.open) return;
        const { seq, data } = unpackBlock(frame);
        order.take(seq, data).forEach(r => out.push(...r.item));
        sender.confirm(out.length / 2 - 1, order.complete);
      }, random() * 6);
    } };
    return l;
  };
  sender = new BlockSender(link(Infinity));
  [30, 55, Infinity, 90].forEach(life => sender.addLane(link(life)));
  const total = 600;
  for (let n = 0; n < total; n++) { await sender.room(); sender.send(block(n), async () => block(n)); }
  await sender.settled();
  sender.stop();
  assert.equal(sender.confirmedBytes, total * 2);
  assert.deepEqual(out, Array.from({ length: total }, (_, n) => [...block(n)]).flat());
});
