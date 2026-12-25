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
      trustedProxies: ['192.0.2.0/24'], trustProxy: 'cloudflare', storage: 'memory',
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
  assert.equal((await get('/.env', { headers: { 'cf-connecting-ip': '192.0.2.42' } })).status, 404);
  assert.equal(await service.isBanned('127.0.0.1'), true);
  assert.equal((await get('/actuator/health')).status, 403);
  await service.unban('127.0.0.1');
  assert.equal((await get('/actuator/health')).status, 200);

  const admin = '/shield/admin';
  const login = await get(admin + '/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'test', password: 'test-password' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const state = () => get(admin + '/api/state', { headers: { cookie } });
  assert.equal((await state()).status, 200);
  assert.equal((await get(admin + '/logout', { method: 'POST', headers: { cookie } })).status, 403);
  assert.equal((await get(admin + '/logout', { method: 'POST', headers: { cookie, 'x-shield-admin': '1' } })).status, 200);
  assert.equal((await state()).status, 401);
});
