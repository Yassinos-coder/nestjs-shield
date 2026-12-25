const assert = require('node:assert/strict');
const test = require('node:test');
const { IpUtil } = require('../dist');

const request = (forwarded) => ({ headers: { 'x-forwarded-for': forwarded }, socket: { remoteAddress: '10.0.0.2' } });

test('one trusted proxy: the address it saw wins over what the client wrote', () => {
  assert.equal(IpUtil.resolve(request('6.6.6.6, 203.0.113.9'), 1), '203.0.113.9');
});

test('two trusted proxies: skips the inner proxy, ignores the client prefix', () => {
  assert.equal(IpUtil.resolve(request('6.6.6.6, 203.0.113.9, 10.0.0.1'), 2), '203.0.113.9');
});

test('fewer entries than trusted proxies: takes the earliest', () => {
  assert.equal(IpUtil.resolve(request('203.0.113.9'), 3), '203.0.113.9');
});

test('trustProxy true still takes the first entry', () => {
  assert.equal(IpUtil.resolve(request('203.0.113.9, 10.0.0.1'), true), '203.0.113.9');
});
