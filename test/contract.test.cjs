const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { RedisStorage, ShieldService } = require('../dist');

if (process.env.SHIELD_TEST_RUST === '1') {
  test('standalone Rust peer and Shield exchange Redis bans in both directions', async t => {
    const url = new URL(process.env.SHIELD_TEST_REDIS_URL);
    assert.match(url.href, /^redis:\/\/127[.]0[.]0[.]1:\d+\/?$/);
    const dir = mkdtempSync(join(tmpdir(), 'shield-peer-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const exe = join(dir, process.platform === 'win32' ? 'peer.exe' : 'peer');
    execFileSync('rustc', ['conformance/peer.rs', '-o', exe]);
    const client = new (require('ioredis'))(url.href);
    t.after(() => client.quit());
    const keyPrefix = 'shield-test:' + randomUUID();
    const service = new ShieldService({}, new RedisStorage({ client, keyPrefix }));
    for (const [ip, alias] of [['192.0.2.1', '::ffff:192.0.2.1'], ['2001:db8:0:3::1', '2001:db8:0:3::ff']]) {
      await service.ban(ip, 60000);
      execFileSync(exe, [url.port, keyPrefix, alias, 'read']);
      await service.unban(ip);
      execFileSync(exe, [url.port, keyPrefix, ip, 'write']);
      assert.ok(await service.isBanned(alias));
    }
  });
}
