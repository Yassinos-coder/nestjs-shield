const test = require('node:test');
const assert = require('node:assert/strict');
const { Module, Controller, Get } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ShieldModule, ShieldService } = require('../dist');

test('Express probes wait for a real miss, guard honors peer trust, dashboard logout revokes cookies', async t => {
  Object.assign(process.env, { SHIELD_DASH: 'true', SHIELD_ADMIN_USER: 'test', SHIELD_ADMIN_PASSWORD: 'test-password' });
  class Routes {
    health() { return 'ok'; }
  }
  Controller('actuator')(Routes);
  Get('health')(Routes.prototype, 'health', Object.getOwnPropertyDescriptor(Routes.prototype, 'health'));
  class App {}
  Module({
    imports: [ShieldModule.forEnv({
      trustedProxies: ['192.0.2.0/24'], trustProxy: 'cloudflare', storage: 'memory', skipPaths: ['/wp-login.php'], probes: true, enabled: true,
      autoBan: { threshold: 1, window: 60000, banDuration: 60000 },
    })],
    controllers: [Routes],
  })(App);
  const app = await NestFactory.create(App, { logger: false, abortOnError: false });
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const get = (path, options) => fetch(url + path, options);
  const service = app.get(ShieldService);
  assert.equal((await get('/actuator/health')).status, 200);
  assert.equal(await service.isBanned('127.0.0.1'), false);
  assert.equal((await get('/wp-login.php')).status, 404);
  assert.equal(await service.isBanned('127.0.0.1'), false);
  assert.equal((await get('/.env', { headers: { 'cf-connecting-ip': '192.0.2.42' } })).status, 404);
  assert.equal(await service.isBanned('127.0.0.1'), true);
  assert.equal((await get('/actuator/health')).status, 403);
  await service.unban('127.0.0.1');
  assert.equal((await get('/actuator/health')).status, 200);

  const admin = '/shield/admin';
  assert.match(await (await get(admin)).text(), /password/i);
  const login = await get(admin + '/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'test', password: 'test-password' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const state = () => get(admin + '/api/state', { headers: { cookie } });
  assert.equal((await state()).status, 200);
  const headers = { cookie, 'x-shield-admin': '1', 'content-type': 'application/json' };
  const change = (path, method, body) => get(admin + '/api/' + path, { method, headers, body: JSON.stringify(body) });
  assert.match(await (await get(admin, { headers })).text(), /Active bans/);
  assert.equal((await get(admin + '/api/events', { headers })).status, 200);
  assert.equal((await change('settings', 'PATCH', { blacklist: { cidrs: ['bad'] } })).status, 400);
  assert.equal((await change('settings', 'PATCH', {
    attackMode: true, rateLimit: { limit: 100, ttl: 60000, algorithm: 'fixed-window' },
    autoBan: { threshold: 10, window: 60000, banDuration: 60000, escalate: false },
    blacklist: { ips: ['192.0.2.1'], cidrs: ['192.0.2.0/24'] },
  })).status, 200);
  assert.equal((await (await state()).json()).effective.rateLimit.limit, 20);
  assert.equal((await change('settings', 'PATCH', { enabled: false })).status, 200);
  assert.equal((await get('/.env')).status, 404);
  assert.equal(await service.isBanned('127.0.0.1'), false);
  assert.equal((await change('settings', 'DELETE')).status, 200);
  assert.equal((await change('bans', 'POST', { ip: '2001:db8::5', minutes: 1 })).status, 200);
  const list = await (await get(admin + '/api/bans', { headers })).json();
  assert.equal(list.bans[0].ip, '2001:db8::');
  assert.equal((await change('bans/2001%3Adb8%3A%3A', 'DELETE')).status, 200);
  assert.equal(await service.isBanned('2001:db8::1'), false);
  assert.equal((await get(admin + '/logout', { method: 'POST', headers: { cookie } })).status, 403);
  assert.equal((await get(admin + '/logout', { method: 'POST', headers: { cookie, 'x-shield-admin': '1' } })).status, 200);
  assert.equal((await state()).status, 401);
});
