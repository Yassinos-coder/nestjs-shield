const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ShieldService, ShieldEngine, MemoryStorage, IpUtil, KeyUtil } = require('../dist');
const { EnvConfig } = require('../dist/config/env-config');
const { createProbeMiddleware } = require('../dist/probes/probe.middleware');
const { StorageFactory } = require('../dist/storage/storage.factory');
const { AdminAuthService } = require('../dist/admin/services/admin-auth.service');

const req = { ip: '203.0.113.9', headers: {} };
const res = { setHeader() {} };
const autoBan = { threshold: 1, window: 60000, banDuration: 60000 };
const rateLimit = { limit: 1, ttl: 60000 };

test('default limits and signals separate throttling from abuse', async () => {
  assert.equal(EnvConfig.build({}).rateLimit.limit, 300);
  const storage = new MemoryStorage();
  const engine = new ShieldEngine({ autoBan, rateLimit }, storage);
  await engine.run(req, res);
  for (let i = 0; i < 3; i++) assert.equal((await engine.run(req, res)).exception.getStatus(), 429);
  await engine.run(req, res, { blacklist: { ips: [req.ip] } });
  assert.equal(await storage.get('shield:ban:' + req.ip), null);
  await engine.run(req, res, { userAgent: { requirePresent: true } });
  assert.ok(await storage.get('shield:ban:' + req.ip));
});

test('observe layers independently without banning, delaying or masking later decisions', async () => {
  const events = [];
  const engine = new ShieldEngine({
    autoBan, rateLimit, userAgent: { requirePresent: true }, slowDown: { delayAfter: 0, delayMs: 10 },
    observeOnly: ['user-agent', 'slow-down'], onEvent: e => events.push(e),
  }, new MemoryStorage());
  const first = await engine.run(req, res);
  assert.ok(first.allowed && !first.delayMs);
  assert.equal((await engine.run(req, res)).exception.getStatus(), 429);
  assert.deepEqual(events.filter(e => e.type === 'observe').map(e => e.layer), ['user-agent', 'slow-down', 'user-agent']);
});

test('probe middleware waits for 404 and respects exclusions and real downloads', async () => {
  const hits = [];
  const middleware = createProbeMiddleware({ resolveIp: () => req.ip, recordViolation: async ip => hits.push(ip) },
    { exclude: ['/wp-admin*'] });
  for (const [url, statusCode] of [['/exports/report.zip',404], ['/files/schema.sql',404], ['/actuator/health',200],
    ['/wp-admin',404], ['/.env',403], ['/.env?x',404]]) {
    const response = new EventEmitter();
    middleware({ ...req, url }, response, () => {});
    assert.equal(hits.length, 0);
    response.statusCode = statusCode;
    response.emit('finish');
  }
  assert.deepEqual(hits, [req.ip]);
});

test('socket controls proxy trust, including custom headers and intermediate hops', () => {
  const request = { ...req, headers: { 'cf-connecting-ip': '192.0.2.1', 'x-real-ip': '192.0.2.2',
    'x-forwarded-for': '192.0.2.3, 198.51.100.1' }, socket: { remoteAddress: '10.0.0.1' } };
  const ranges = ['10.0.0.0/8'];
  assert.equal(IpUtil.resolve(request, 2, undefined, ranges), '198.51.100.1');
  assert.equal(IpUtil.resolve(request, false, 'x-real-ip', ranges), '192.0.2.2');
  assert.equal(IpUtil.resolve(request, 'cloudflare', undefined, []), '10.0.0.1');
  assert.equal(IpUtil.resolve(request, false, 'x-real-ip', []), '10.0.0.1');
  delete request.headers['cf-connecting-ip'];
  assert.equal(IpUtil.resolve(request, 'cloudflare', undefined, ranges), '10.0.0.1');
});

test('IPv6 addresses share quotas and bans within a /64 only', async () => {
  const store = new MemoryStorage();
  const service = new ShieldService({}, store);
  const engine = new ShieldEngine({ autoBan, rateLimit }, store);
  const run = ip => engine.run({ ...req, ip }, res);
  assert.ok((await run('2001:db8::1')).allowed);
  assert.equal((await run('2001:db8::2')).exception.getStatus(), 429);
  await service.ban('2001:db8::3', 60000);
  assert.equal((await run('2001:db8::4')).exception.getStatus(), 403);
  assert.ok((await run('2001:db8:1::1')).allowed);
  await service.unban('2001:db8::1');
  assert.equal(await service.isBanned('2001:db8::3'), false);
});

test('header rotation and omission share one IP ceiling and keys stay bounded', async () => {
  const keyBy = { header: 'x-key' };
  const engine = new ShieldEngine({ rateLimit: { ...rateLimit, keyBy } }, new MemoryStorage());
  const first = { ...req, headers: { 'x-key': 'secret'.repeat(500) } };
  const key = KeyUtil.fromRequest(first, req.ip, keyBy);
  assert.ok(key.length <= 80 && !key.includes('secret'));
  assert.ok((await engine.run(first, res)).allowed);
  assert.equal((await engine.run({ ...req, headers: { 'x-key': 'new' } }, res)).allowed, false);
  assert.equal((await engine.run(req, res)).allowed, false);
});

test('verified identity budgets and policy headers use the configured window', async () => {
  const headers = {};
  const response = { setHeader: (k,v) => headers[k] = v };
  for (const standardHeaders of ['draft-7', 'draft-12']) {
    const engine = new ShieldEngine({ rateLimit: { ...rateLimit, standardHeaders,
      keyBy: () => 'verified', limitFor: () => 5 } }, new MemoryStorage());
    await engine.run(req, response);
    assert.equal(headers['RateLimit-Policy'], standardHeaders === 'draft-7' ? '5;w=60' : '"shield";q=5;w=60');
  }
  assert.equal(headers.RateLimit, '"shield";r=4;t=0');
});

test('counter churn preserves bans and rejected sliding hits are not charged', async () => {
  const store = new MemoryStorage({ maxKeys: 2 });
  await store.set('shield:ban:ip', 'expiry', 60000);
  for (let i = 0; i < 10; i++) await store.increment(String(i), 60000);
  assert.equal(await store.get('shield:ban:ip'), 'expiry');
  await store.slidingWindowCounter('hits', 60000, 1);
  await store.slidingWindowCounter('hits', 60000, 1);
  const [key] = await store.scan('hits:', 1);
  assert.equal(await store.get(key), '1');
});

test('failure rules can be checked and cleared independently', async () => {
  const service = new ShieldService({}, new MemoryStorage());
  const rule = { threshold: 2, window: 60000 };
  assert.equal((await service.recordFailure('login:42', rule)).blocked, false);
  assert.equal((await service.recordFailure('login:42', rule)).blocked, true);
  assert.equal(await service.isBlocked('login:42', rule), true);
  await service.clearFailure('login:42');
  assert.equal(await service.isBlocked('login:42', rule), false);
});

test('hung Redis trips breaker, divides fallback budgets and closes sensitive routes', { timeout: 2000 }, async () => {
  let calls = 0;
  const client = { eval: () => { calls++; return new Promise(() => {}); } };
  const store = StorageFactory.build({ storage: { type: 'redis', client, commandTimeout: 20, instanceCount: 2 } });
  const config = { ...rateLimit, limit: 2 };
  const engine = new ShieldEngine({ rateLimit: config }, store);
  assert.ok((await engine.run(req, res)).allowed);
  assert.equal((await engine.run(req, res)).allowed, false);
  assert.equal(calls, 1);
  await assert.rejects(engine.run(req, res, { rateLimit: { ...config, failPolicy: 'closed' } }), { status: 503 });
  await store.dispose();
});

test('dashboard shares failed attempts and logout revokes signed cookies', async () => {
  Object.assign(process.env, { SHIELD_DASH: 'true', SHIELD_ADMIN_USER: 'tester', SHIELD_ADMIN_PASSWORD: 'fixture' });
  const engine = new ShieldEngine({}, new MemoryStorage());
  const auth = new AdminAuthService(engine);
  const other = new AdminAuthService(engine);
  const body = { username: 'tester', password: 'fixture' };
  const headers = {};
  await auth.login(req, { setHeader: (_, v) => headers.cookie = v.split(';')[0] }, body);
  const session = { ...req, headers };
  assert.equal(await auth.pageState(session), 'dashboard');
  await auth.logout(session, res);
  assert.equal(await auth.pageState(session), 'login');
  for (let i = 0; i < 5; i++) await assert.rejects(auth.login(req, res, { ...body, password: 'wrong' }), { status: 401 });
  await assert.rejects(other.login(req, res, body), { status: 429 });
});
