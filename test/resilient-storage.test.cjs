const assert = require('node:assert/strict');
const test = require('node:test');
const { ResilientStorage } = require('../dist/storage/resilient.storage');
const { StorageFactory } = require('../dist/storage/storage.factory');

test('emits one event on fallback and another when primary storage recovers', async () => {
  let available = false;
  const events = [];
  const primary = {
    async increment() {
      if (!available) throw new Error('redis unavailable');
      return { count: 10, expiresAt: Date.now() + 1_000 };
    },
  };
  const storage = new ResilientStorage(primary, {
    failOpen: true,
    circuitBreakMs: 0,
    onEvent(event) {
      events.push(event);
    },
  });

  assert.equal((await storage.increment('key', 1_000)).count, 1);
  assert.equal((await storage.increment('key', 1_000)).count, 2);
  assert.deepEqual(events.map((event) => event.type), ['storage-fallback']);
  assert.equal(events[0].operation, 'increment');

  available = true;
  assert.equal((await storage.increment('key', 1_000)).count, 10);
  assert.deepEqual(events.map((event) => event.type), ['storage-fallback', 'storage-recovered']);

  await storage.dispose();
});

test('StorageFactory forwards storage health events from Redis fallback', async () => {
  const events = [];
  const storage = StorageFactory.build({
    storage: {
      type: 'redis',
      client: {
        async eval() {
          throw new Error('redis unavailable');
        },
      },
    },
    onEvent(event) {
      events.push(event);
    },
  });

  await storage.increment('key', 1_000);
  assert.equal(events[0].type, 'storage-fallback');
  await storage.dispose?.();
});

test('cached and outage bans survive a transition without shortening a remote ban', async t => {
  const { MemoryStorage } = require('../dist');
  const primary = new MemoryStorage();
  const store = new ResilientStorage(primary, { failOpen: true, circuitBreakMs: 0 });
  t.after(() => store.dispose());
  const until = String(Date.now() + 60000);
  const longer = String(Date.now() + 120000);
  await primary.set('shield:ban:first', until, 60000);
  assert.equal(await store.get('shield:ban:first'), until);
  const originalGet = primary.get;
  const originalSet = primary.set;
  primary.get = primary.set = async () => { throw new Error('offline'); };
  assert.equal(await store.get('shield:ban:first'), until);
  await store.set('shield:ban:second', until, 60000);
  await store.set('shield:ban:third', until, 60000);
  primary.get = originalGet;
  primary.set = originalSet;
  await primary.set('shield:ban:third', longer, 120000);
  assert.equal(await store.get('shield:ban:second'), until);
  assert.equal(await primary.get('shield:ban:third'), longer);
});

test('a closed route can opt into fallback without changing concurrent requests', async () => {
  const { ShieldEngine } = require('../dist');
  const store = StorageFactory.build({ storage: {
    type: 'redis', failOpen: false, client: { eval: async () => { throw new Error('offline'); } },
  } });
  const rateLimit = { limit: 1, ttl: 60000 };
  const engine = new ShieldEngine({ rateLimit }, store);
  const run = overrides => engine.run({ ip: '192.0.2.1', headers: {} }, { setHeader() {} }, overrides);
  await Promise.all([
    run({ rateLimit: { ...rateLimit, failPolicy: 'open' } }).then(result => assert.ok(result.allowed)),
    assert.rejects(run(), { status: 503 }),
  ]);
  await store.dispose();
});
