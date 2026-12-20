const assert = require('node:assert/strict');
const test = require('node:test');
const { AutoBanCheck } = require('../dist/checks/auto-ban.check');
const { MemoryStorage } = require('../dist/storage/memory.storage');

const IP = '203.0.113.9';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const config = { threshold: 10, window: MINUTE, banDuration: 5 * MINUTE, escalate: true };

test('a burst of simultaneous violations gives one ban of the first length', async () => {
  const storage = new MemoryStorage();

  const results = await Promise.all(Array.from({ length: 400 }, () => AutoBanCheck.recordViolation(storage, IP, config)));

  assert.deepEqual(results.filter((duration) => duration !== null), [config.banDuration]);
  storage.dispose();
});

test('a later ban still doubles once the earlier one has ended', async () => {
  const storage = new MemoryStorage();
  const offend = async () => {
    let duration = null;
    for (let i = 0; i < config.threshold; i += 1) duration = await AutoBanCheck.recordViolation(storage, IP, config);
    return duration;
  };

  assert.equal(await offend(), config.banDuration);
  await storage.delete(`shield:ban:${IP}`);
  assert.equal(await offend(), config.banDuration * 2);
  storage.dispose();
});

test('escalation stops at a day unless a maximum is set', async () => {
  const storage = new MemoryStorage();
  await storage.increment(`shield:ban-count:${IP}`, DAY, 30);
  const offend = async (ban) => {
    let duration = null;
    for (let i = 0; i < ban.threshold; i += 1) duration = await AutoBanCheck.recordViolation(storage, IP, ban);
    await storage.delete(`shield:ban:${IP}`);
    return duration;
  };

  assert.equal(await offend(config), DAY);
  assert.equal(await offend({ ...config, maxBanDuration: 7 * DAY }), 7 * DAY);
  assert.equal(await offend({ ...config, banDuration: 2 * DAY, escalate: false }), 2 * DAY);
  storage.dispose();
});
