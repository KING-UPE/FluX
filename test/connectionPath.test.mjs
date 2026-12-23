import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyPath, readPath } from '../src/lib/connectionPath.ts';

const c = (candidateType, address) => ({ candidateType, address });

test('a relay on either end is a relay', () => {
  assert.equal(classifyPath(c('relay', '203.0.113.9'), c('host')), 'relay');
  assert.equal(classifyPath(c('host'), c('relay', '203.0.113.9')), 'relay');
});

test('nearby devices are local, with visible and with hidden addresses', () => {
  for (const address of ['192.168.1.20', '10.0.0.4', '172.16.0.2', '172.31.9.9', '169.254.1.1', 'fe80::1', 'fd12:3456::1']) {
    assert.equal(classifyPath(c('host', '192.168.1.5'), c('host', address)), 'local', address);
  }
  assert.equal(classifyPath(c('host'), c('host', '1f3a9c.local')), 'local');
  assert.equal(classifyPath(c('host'), c('host', null)), 'local');
  // Only one of the two devices could look up the other one's hidden name.
  assert.equal(classifyPath(c('host'), c('prflx', '')), 'local');
  assert.equal(classifyPath(c('prflx'), c('host', null)), 'local');
});

test('devices behind different routers are on the internet', () => {
  assert.equal(classifyPath(c('srflx', '203.0.113.5'), c('srflx', '198.51.100.7')), 'internet');
  assert.equal(classifyPath(c('prflx'), c('prflx', '')), 'internet');
  assert.equal(classifyPath(c('host'), c('host', '198.51.100.7')), 'internet');
  assert.equal(classifyPath(c('host'), c('srflx', '172.32.0.1')), 'internet');
});

test('public IPv6 addresses are local only inside the same network', () => {
  const own = ['203.0.113.5', '2001:db8:0:1:aaaa::1'];
  assert.equal(classifyPath(c('host'), c('srflx', '2001:0DB8::1:bbbb:0:0:2'), own), 'local');
  assert.equal(classifyPath(c('host'), c('srflx', '2001:db8:0:2::2'), own), 'internet');
  assert.equal(classifyPath(c('host'), c('srflx', '2001:db8:0:2::2')), 'internet');
});

test('reads the pair in use from Chrome, Firefox and older reports', () => {
  const candidates = [
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: 'host', address: '192.168.1.5' }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.6' }],
    ['L2', { id: 'L2', type: 'local-candidate', candidateType: 'relay', address: '203.0.113.9' }],
    ['R2', { id: 'R2', type: 'remote-candidate', candidateType: 'srflx', address: '198.51.100.7' }],
  ];
  const pair = (id, n, extra) => [id, { id, type: 'candidate-pair', localCandidateId: `L${n}`, remoteCandidateId: `R${n}`, ...extra }];
  const done = { nominated: true, state: 'succeeded' };

  const chrome = [...candidates, pair('P1', 1, done), pair('P2', 2, done), ['T', { id: 'T', type: 'transport', selectedCandidatePairId: 'P2' }]];
  assert.equal(readPath(chrome), 'relay');
  assert.equal(readPath([...candidates, pair('P1', 1, done), pair('P2', 2, { ...done, selected: true })]), 'relay');
  assert.equal(readPath([...candidates, pair('P2', 2, { state: 'in-progress' }), pair('P1', 1, done)]), 'local');
  assert.equal(readPath(candidates), null);
  assert.equal(readPath([pair('P1', 1, done)]), null);
});
