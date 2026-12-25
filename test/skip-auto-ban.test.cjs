const assert = require('node:assert/strict');
const test = require('node:test');
const { ShieldEngine } = require('../dist/shield.engine');

// A storage whose rate limit always refuses, and that counts violations the way auto-ban stores them.
const makeStorage = () => {
  const violations = [];

  return {
    violations,
    async consumeToken() {
      return { allowed: false, remaining: 0, resetMs: 1_000, limit: 1 };
    },
    async increment(key) {
      violations.push(key);

      return { count: violations.length, resetMs: 60_000 };
    },
    async get() {
      return null;
    },
    async set() {},
    async delete() {},
  };
};

const engine = (storage) =>
  new ShieldEngine({ rateLimit: { limit: 1, ttl: 60_000 }, autoBan: { on: ['rate-limit'], threshold: 100, window: 60_000, banDuration: 60_000 } }, storage);
const request = { headers: {}, ip: '203.0.113.9' };
const response = { setHeader() {} };

test('a rejection on a route that skips auto-ban is not counted toward banning the address', async () => {
  const storage = makeStorage();

  const result = await engine(storage).run(request, response, { skip: ['auto-ban'] });

  assert.equal(result.allowed, false);
  assert.equal(result.exception.getStatus(), 429);
  assert.equal(storage.violations.length, 0);
});

test('a rejection on any other route still counts as a violation', async () => {
  const storage = makeStorage();

  await engine(storage).run(request, response, {});

  assert.equal(storage.violations.length, 1);
});
