# nestjs-shield

**Protect your NestJS API in one module.** Rate limiting, automatic bans, IP lists, bot and scanner blocking, and a built-in admin dashboard, with no extra services required.

[Documentation website](https://yassinos-coder.github.io/nestjs-shield/) · [Docs on Docs7](https://yassinos-coder-nestjs-shield.docs7.io) · [Contributing](https://github.com/Yassinos-coder/nestjs-shield/blob/main/CONTRIBUTING.md) · [npm](https://www.npmjs.com/package/nestjs-shield)

```ts
// app.module.ts
@Module({ imports: [ShieldModule.forEnv()] })
export class AppModule {}
```

With `forEnv()`, the guard limits matched Nest HTTP routes to 300 requests per minute per IP by default. Health checks and explicitly skipped routes are exempt. Unmatched paths bypass the guard. On Express, scanner misses can still count toward a ban.

**Upgrading from 1.x** — Replace `trustProxy: true` with a verified hop count and restrict ingress peers. The old boolean no longer enables forwarding. Set `SHIELD_LIMIT=60` to keep the previous budget. To restore the previous ban signals, set `autoBan.on` to `['user-agent', 'probe', 'blacklist', 'rate-limit']` alongside your threshold and durations.

IPv6 limits and bans now cover the /64. IP lists and logs retain full addresses. A manual IPv6 ban affects the whole network. Coordinate all shared Redis writers using the [v2 contract](https://github.com/Yassinos-coder/nestjs-shield/blob/main/conformance/CONTRACT.md) before rollout. Migrate active IPv6 bans and drain old burst leases. Existing dashboard sessions require a new login.

**Want it already wired into a full API?** Deploy the ready-made NestJS starter (API + Redis, with nestjs-shield, input sanitization and an `AGENTS.md` for AI coding agents) in one click:

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/nestjs-api-redis)

Source: [nestjs-api-railway-template](https://github.com/Yassinos-coder/nestjs-api-railway-template)

**On this page:** [Install](#install) · [Quick start](#quick-start) · [Behind a proxy](#behind-a-proxy-do-this-first) · [What it protects against](#what-it-protects-against) · [Configuration](#configuration) · [Recipes](#recipes) · [Admin dashboard](#admin-dashboard) · [Reference](#reference) · [Troubleshooting](#troubleshooting) · [Contributing](#contributing)

---

## Install

```bash
npm install nestjs-shield
npm install ioredis   # only if you want Redis (recommended for more than one server)
```

Needs Node 18+ and NestJS 9, 10, 11 or 12 on the Express adapter (NestJS 12 needs Node 20+).
Also published to GitHub Packages as `@yassinos-coder/nestjs-shield` ([how](#publishing-for-maintainers)).

## Quick start

### Option 1: configure with environment variables (recommended)

```ts
import { ShieldModule } from 'nestjs-shield';

@Module({
  imports: [ShieldModule.forEnv()],
})
export class AppModule {}
```

```env
# .env: all optional, these are the defaults
SHIELD_LIMIT=300                # requests allowed per window, per client
SHIELD_TTL=60000                # window length in milliseconds
SHIELD_TRUST_PROXY=false   # see "Behind a proxy" below
REDIS_URL=redis://localhost:6379   # leave empty to keep counters in memory
```

The full list of variables is in [Configuration](#configuration).

### Option 2: configure in code

```ts
ShieldModule.forRoot({
  trustProxy: false,
  rateLimit: { limit: 300, ttl: 60_000 },
  autoBan: { threshold: 10, window: 60_000, banDuration: 5 * 60_000 },
  probes: true,
});
```

### Option 3: configure from your own config service

```ts
ShieldModule.forRootAsync({
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    trustProxy: false,
    storage: { type: 'redis', url: config.getOrThrow('REDIS_URL') },
    rateLimit: { limit: config.get('RATE_LIMIT', 300), ttl: 60_000 },
  }),
});
```

### Option 4: middleware style, from `main.ts`

```ts
import { Shield } from 'nestjs-shield';

const app = await NestFactory.create(AppModule);
Shield.applyTo(app, { rateLimit: { limit: 300, ttl: 60_000 } });
```

Use middleware alone to limit all requests, including unmatched paths. Combining it with the module can count matched routes twice.

---

## Behind a proxy: do this first

Use the socket address for a directly exposed server. Behind a proxy, restrict access to the ingress and configure the address source it controls. Forwarding headers are client input unless the ingress overwrites them or appends a verified hop.

| Ingress | Setting |
| --- | --- |
| [Railway](https://docs.railway.com/networking/public-networking/specs-and-limits) | `ipHeader: 'x-real-ip'` |
| [Render](https://render.com/articles/how-render-handles-ddos-attacks) | Use a numeric `trustProxy` after verifying the number of hops in `X-Forwarded-For` on every ingress path |
| Cloudflare directly in front of your origin | `trustProxy: 'cloudflare'` with the current Cloudflare ingress CIDRs |
| One reverse proxy that appends the peer IP | `trustProxy: 1` |
| Direct connection | Leave forwarding options unset |

```ts
ShieldModule.forEnv({
  trustProxy: 1,
  trustedProxies: ['192.0.2.10/32'], // replace with your actual ingress addresses
});
```

`trustedProxies` checks the socket peer before reading any forwarding header. An empty list trusts nobody. Without this list, restrict the origin at the network level before enabling any header. Numeric mode walks from the right and stops at the first untrusted address or the configured hop count. Cloudflare mode falls back to the socket when its header is missing or invalid. A custom `ipResolver` handles all trust checks itself.

Before rollout, compare `shield.resolveIp(req)` with the known client address in staging. Check each path to the origin. A supplied `CF-Connecting-IP` must have no effect on Railway or Render. There is no assumed Render hop count.

---

## What it protects against

Each protected request passes these checks in this order. The first one that rejects ends the request.

| # | Layer | What it does | Rejects with |
| --- | --- | --- | --- |
| 1 | **Whitelist** | Trusted addresses skip everything else | (allowed) |
| 2 | **Blacklist** | Blocks listed IPs and CIDR ranges | 403 |
| 3 | **Auto-ban** | Bans repeated violations of selected rules, doubling the duration on repeat offences | 403 + `Retry-After` |
| 4 | **User-Agent** | Blocks, allows or requires user agents | 403 |
| 5 | **Payload** | Checks declared or available byte sizes and headers | 413 body / 431 headers |
| 6 | **Burst** | Caps concurrent in-flight requests per IP (slowloris cover) | 429 |
| 7 | **Rate limit** | Five algorithms, standard `RateLimit-*` headers | 429 + `Retry-After` |
| 8 | **Slow-down** | Adds a growing delay as a client nears the limit | (delayed) |

Also built in:

- **Scanner probes.** Hits on `/.env`, `/wp-login.php`, `/phpmyadmin` and similar paths count only after an unmatched request finishes with HTTP 404. Generic file extensions are excluded from the defaults.
- **Health checks are left alone.** `/health`, `/healthz`, `/livez`, `/readyz` and `/api/health` skip the shield by default.
- **Redis can fail without taking you down.** If Redis is unreachable the shield keeps counting in memory and logs a warning, instead of failing requests.
- **Storage health events.** `onEvent` reports when Redis fallback starts and when the primary storage recovers.
- **Admin dashboard** with live traffic, charts, bans and editable limits.

---

## Configuration

### Environment variables (used by `forEnv()`)

| Variable | Default | What it does |
| --- | --- | --- |
| `SHIELD_ENABLED` | `true` | Set `false` to switch the shield off |
| `SHIELD_LIMIT` | `300` | Requests allowed per window, per client |
| `SHIELD_TTL` | `60000` | Window length in **milliseconds** |
| `SHIELD_ALGORITHM` | `token-bucket` | `token-bucket`, `sliding-window`, `sliding-window-log`, `fixed-window`, `leaky-bucket` |
| `SHIELD_TRUST_PROXY` | off | A positive hop count or `cloudflare` |
| `SHIELD_TRUSTED_PROXIES` | unset | Comma-separated trusted proxy CIDRs |
| `SHIELD_IP_HEADER` | unset | Ingress-controlled header such as `x-real-ip` |
| `SHIELD_AUTOBAN_THRESHOLD` | `10` | Selected violations inside the window that trigger a ban |
| `SHIELD_AUTOBAN_WINDOW` | `60000` | Window for counting violations, in ms |
| `SHIELD_AUTOBAN_DURATION` | `300000` | First ban length in ms (doubles on repeat offences) |
| `SHIELD_BURST_MAX` | off | Max concurrent requests per IP |
| `SHIELD_MAX_BODY_BYTES` | off | Max request body size |
| `SHIELD_PROBES` | `true` | Count scanner probes toward auto-ban |
| `SHIELD_SKIP_PATHS` | health checks | Comma-separated paths the shield ignores |
| `SHIELD_REDIS_URL` or `REDIS_URL` | memory | Use Redis for counters and bans |
| `SHIELD_DASH` | off | `true` turns on the [admin dashboard](#admin-dashboard) |
| `SHIELD_ADMIN_USER`, `SHIELD_ADMIN_PASSWORD` | none | Dashboard login (required when the dashboard is on) |
| `SHIELD_ADMIN_SECRET` | random at startup | Set the same strong signing secret on all instances |

Anything you pass to `forEnv({ ... })` overrides the environment, for example `ShieldModule.forEnv({ userAgent: { requirePresent: true } })`.

### Full option reference (`forRoot` / `forRootAsync`)

```ts
ShieldModule.forRoot({
  enabled: true,                      // master switch
  observeOnly: false,                 // true or a list such as ['rate-limit']

  // ---- who is the client? -------------------------------------------------
  trustProxy: false,                  // or a hop count or 'cloudflare'
  // trustedProxies: ['192.0.2.10/32'],
  // ipHeader: 'x-real-ip',          // read the IP from this header instead
  // ipResolver: (req) => '...',         // or compute it yourself

  // ---- where counters live ------------------------------------------------
  storage: 'memory',                  // default. Or { type: 'memory', maxKeys: 100_000 }
  // storage: { type: 'redis', url: process.env.REDIS_URL },        // library manages the connection
  // storage: { type: 'redis', client: myIoredisClient },           // or bring your own client
  // storage: { type: 'redis', url, failOpen: false },              // opt out of the memory fallback
  banStorage: undefined,              // keep bans in a different store than counters

  // ---- the layers (all optional) -----------------------------------------
  rateLimit: {
    algorithm: 'token-bucket',        // see "Algorithms"
    limit: 300,                        // requests per window
    ttl: 60_000,                      // window, ms
    keyBy: 'ip',                      // 'ip' | { header: 'x-api-key' } | (req) => string
    skip: (req) => false,             // exempt some requests from the limit only
    headers: true,                    // send RateLimit-* headers
    standardHeaders: 'draft-7',       // or 'draft-6' or 'draft-12'
  },
  autoBan: {
    on: ['user-agent', 'probe'],      // optionally include 'blacklist' and 'rate-limit'
    threshold: 10,                    // violations that trigger a ban...
    window: 60_000,                   // ...within this many ms
    banDuration: 300_000,             // first ban, ms
    escalate: true,                   // double on every repeat
    maxBanDuration: 86_400_000,       // cap for escalated bans, 24 hours when unset
  },
  whitelist: { ips: [], cidrs: [] },  // skip every check
  blacklist: { ips: [], cidrs: [], statusCode: 403 },
  userAgent: { block: [/curl/i], allow: [/googlebot/i], requirePresent: true },
  burst: { maxConcurrent: 50 },
  payload: { maxBodyBytes: 1_000_000, maxHeaderBytes: 16_384 },
  slowDown: { delayAfter: 30, delayMs: (hit) => hit * 50, maxDelayMs: 2_000 },

  // ---- extras -------------------------------------------------------------
  skipPaths: ['/health', '/metrics*'], // ignored entirely. '*' at the end = prefix. [] disables the defaults
  probes: { exclude: ['/actuator/*'] }, // optional paths list replaces defaults
  rules: { load: async () => ({ blacklist: { ips: ['192.0.2.1'] } }), refreshMs: 30_000 },

  // ---- observability ------------------------------------------------------
  response: {
    rateLimit429: { message: 'Slow down', code: 'RATE_LIMITED', includeRetryAfter: true },
    blocked403:   { message: 'Forbidden', code: 'BLOCKED' },
    payload413:   { message: 'Too large', code: 'TOO_LARGE' },
    onReject: (req, res, info) => {},  // { layer, ip, reason, status, retryAfterMs? }
  },
  onEvent: (event) => {},             // reject, ban, unban and storage health events

  admin: { attackModeFactor: 5, maxEvents: 500 },   // dashboard tuning
});
```

Every option has a short description in your editor too (hover over it).

---

## Recipes

### Use Redis (more than one server)

Memory counters are per process and reset on restart. With several instances, use Redis so everyone shares limits and bans.

```ts
ShieldModule.forRoot({ storage: { type: 'redis', url: process.env.REDIS_URL } });
// or just set REDIS_URL and use ShieldModule.forEnv()
```

The library creates and closes the connection for you (needs `ioredis` installed). Already have a client? Pass `client: yourClient` instead of `url`. If Redis goes down, requests keep working on in-memory counters and a warning is logged at most every 30 seconds.

Redis storage options include `commandTimeout` (100 ms), `circuitBreakMs` (2,000 ms) and `instanceCount` (1). After a failure, Shield pauses Redis calls until the next recovery attempt. The deadline applies to supplied clients too. Disable their offline queue and configure their own timeouts because a deadline cannot cancel queued writes.

Local rate budgets are divided by `instanceCount` with a minimum of one. Each process remembers recently seen bans for up to a minute and replays unexpired local bans on recovery. Counters remain local during an outage. A restart loses pending bans. Set `failOpen: false` to return 503 on storage failures or use `@RateLimit({ limit: 5, ttl: 60_000, failPolicy: 'closed' })` on sensitive routes. Use `'open'` to allow local fallback on a route. Dashboard authentication and unbanning require working storage.

### Change limits on one route

```ts
import { RateLimit, SkipShield, MaxPayload, UserAgentPolicy } from 'nestjs-shield';

@Controller('auth')
export class AuthController {
  @Post('login')
  @RateLimit({ limit: 5, ttl: 60_000 })            // stricter than the global limit
  login() {}

  @Post('upload')
  @MaxPayload({ maxBodyBytes: 10_000_000 })
  upload() {}

  @Get('status')
  @SkipShield()                                    // no checks at all
  status() {}

  @Get('feed')
  @SkipShield('rate-limit', 'slow-down')           // skip only some layers
  // @SkipShield('auto-ban') also keeps this route's own rejections out of the ban count,
  // so a route that is hit in bursts (a webhook) can never get an address banned elsewhere.
  feed() {}
}
```

Other decorators: `@Blacklist`, `@Whitelist`, `@SlowDown`, `@BurstLimit`, `@UserAgentPolicy`. They merge over the global config; anything you leave out falls back to it. They work on a method or a whole controller.

### Catch vulnerability scanners

Scanners request paths like `/.env` and `/wp-login.php` that your app has no route for, so no guard ever sees them. Turn on `probes` (it is on with `forEnv()`) to count only unmatched 404 responses after completion. Set `probes: { exclude: ['/actuator/*'] }` to ignore selected paths. It needs `autoBan` and the Express adapter.

```ts
ShieldModule.forRoot({
  autoBan: { threshold: 5, window: 60_000, banDuration: 600_000 },
  probes: true,                                  // default list
  // probes: { paths: ['/.env', /^\/wp-/, '/admin.php'] }   // or your own
});
```

### Keep IP rules in your database

```ts
ShieldModule.forRootAsync({
  imports: [DatabaseModule],
  inject: [IpRulesRepository],
  useFactory: (rules: IpRulesRepository) => ({
    rules: {
      refreshMs: 30_000,
      load: async () => ({
        whitelist: { ips: await rules.listIps('whitelist') },
        blacklist: { ips: await rules.listIps('blacklist') },
      }),
    },
  }),
});
```

Loaded rules are added to any static `whitelist` and `blacklist`. If a reload fails the last good rules stay in place.

### Ban or unban from your own code

```ts
import { ShieldService } from 'nestjs-shield';

@Injectable()
export class SecurityService {
  constructor(private readonly shield: ShieldService) {}

  block(ip: string) { return this.shield.ban(ip, 24 * 60 * 60 * 1000); }
  release(ip: string) { return this.shield.unban(ip); }
  isBlocked(ip: string) { return this.shield.isBanned(ip); }
  list() { return this.shield.listBans(); }          // { supported, bans: [{ ip, expiresAt }] }
  failedLogin(ip: string) { return this.shield.recordViolation(ip); }   // counts toward auto-ban
}
```

### Share bans between several apps

Use `banStorage` to share bans, violation counters and escalation history. Rate counters stay in the main store.

```ts
ShieldModule.forRoot({
  storage: { type: 'redis', url: process.env.REDIS_URL },
  banStorage: { type: 'redis', url: process.env.SHARED_REDIS_URL, keyPrefix: 'shared' },
});
```

### Audit log and metrics

```ts
ShieldModule.forRoot({
  onEvent: (event) => {
    if (event.type === 'reject') metrics.increment('shield.reject', { layer: event.layer });
    if (event.type === 'ban') audit.log(`banned ${event.ip} for ${event.durationMs}ms (${event.source})`);
    if (event.type === 'storage-fallback') alerts.warn(`Shield storage fallback during ${event.operation}`);
    if (event.type === 'storage-recovered') alerts.info('Shield storage recovered');
  },
});
```

Events: `reject` (`ip`, `layer`, `reason`, `status`, `method`, `path`), `ban` (`ip`, `durationMs`, `source`: `auto`, `manual` or `probe`), `unban`, `storage-fallback` (`operation`, `message`) and `storage-recovered`. Storage health events are emitted on state transitions, not per failed operation. The hook can throw without affecting requests.

### Use it with a global auth guard

The dashboard has its own login, so a global JWT or session guard must let it through. The dashboard controller is already marked public using the common metadata keys (`isPublic`, `IS_PUBLIC_KEY`, `IS_PUBLIC`, `is_public`, `public`, `skipAuth`). If your guard uses a different mechanism, check the request:

```ts
import { ShieldAdmin } from 'nestjs-shield';

canActivate(context) {
  const req = context.switchToHttp().getRequest();
  if (ShieldAdmin.isAdminRequest(req)) return true;
  // ...your normal checks
}
```

### Per-API-key limits

```ts
rateLimit: { limit: 1000, ttl: 60_000, keyBy: { header: 'x-api-key' }, ipLimit: 2000 }
```

Use a function key for a verified identity. Authentication must finish before Shield runs. This example assumes middleware has populated `req.account` from a validated session. An empty key falls back to the IP budget.

```ts
ShieldModule.forRoot({
  rateLimit: {
    limit: 100, ttl: 60_000,
    keyBy: req => {
      const account = req.account as { id: string } | undefined;
      return account ? `account:${account.id}` : '';
    },
    limitFor: req => (req.account as { paid: boolean }).paid ? 500 : undefined,
  },
});
```

Header values are unverified. Shield hashes a single value up to 4,096 characters and applies an IP ceiling first, even for missing, oversized or repeated headers. Set `ipLimit` to adjust that ceiling. It defaults to `limit`. Auto-ban, burst and slow-down always use the IP tracker.

### Monitor a new rule

```ts
ShieldModule.forEnv({
  observeOnly: ['user-agent'],
  userAgent: { block: [/example-crawler/i] },
  onEvent: event => {
    if (event.type === 'observe') metrics.increment('shield.observe', { layer: event.layer });
  },
});
```

Use `true` to observe all layers or list layer names, including `probe`. Observed decisions emit `observe` events with `ip`, `layer`, `reason` and `at`. They do not stop the pipeline, delay requests or issue bans. Counters still advance. Other layers remain enforced. By default only blocked user agents and scanner misses feed automatic bans, including in attack mode.

### Count application failures

```ts
const key = `login:${accountId}`; // stable internal ID
const rule = { threshold: 5, window: 600_000 };
if (await shield.isBlocked(key, rule)) return denyLogin();
if (await verifyPassword()) {
  await shield.clearFailure(key);
  return completeLogin();
}
const verdict = await shield.recordFailure(key, rule);
return denyLogin();
```

`recordFailure` returns `{ count, expiresAt, blocked }`. The threshold failure sets `blocked` for the remainder of the fixed window. Your application chooses the response. These counters do not ban IPs.

---

## Admin dashboard

A live dashboard ships inside the package: traffic charts, blocked requests by layer, top paths and clients, response status mix, latency, active bans, and a live request feed. You can change limits, edit IP rules, ban or unban addresses and switch on **under attack mode** without redeploying.

Turn it on with environment variables:

```env
SHIELD_DASH=true
SHIELD_ADMIN_USER=admin
SHIELD_ADMIN_PASSWORD=use-a-long-random-password
```

Open `/shield/admin` (or `/api/shield/admin` if you use `app.setGlobalPrefix('api')`). It is a 404 unless `SHIELD_DASH=true`.

- **Overview**: requests, block rate, requests per minute, p95 latency, a 30-minute traffic chart, blocked requests by layer, status mix, top paths and top clients (with one-click ban).
- **Controls**: shield on/off, under attack mode (divides the rate limit by `admin.attackModeFactor`, blocks empty and bot-like user agents, tightens auto-ban), rate limit, auto-ban, whitelist and blacklist, manual bans.
- **Live traffic**: every request with the decision, layer, status and latency, with filters.

Good to know:

- Changes are saved in the shield storage and override your code config. With Redis they are shared by every instance within about 2 seconds and survive restarts. With memory storage they reset on restart. "Reset all overrides" returns to your code config.
- The traffic feed and charts are kept in memory per instance (last 500 requests, `admin.maxEvents`).
- Listing bans needs a storage that can scan keys (memory and Redis can).
- Logins use a signed, `HttpOnly`, `SameSite=Strict` cookie (8 hours), failed logins are throttled per IP, and changes require a CSRF header. Five failed attempts in 15 minutes lock that IP tracker until the window ends. Logout revokes the current session in storage. Without `SHIELD_ADMIN_SECRET`, each process generates a random signing key and sessions end on restart. For multiple instances, use shared Redis and the same random secret on every instance. Serve it over HTTPS.
- With a global prefix it works both ways: `setGlobalPrefix('api')` serves it at `/api/shield/admin`. To serve it without the prefix use `setGlobalPrefix('api', { exclude: ['shield/admin', 'shield/admin/{*path}'] })` (NestJS 11 and 12 syntax; on NestJS 10 and below use `'shield/admin(.*)'`).
- If you use a reverse proxy that only routes certain paths to your API, make sure `/shield/admin` (or `/api/...`) reaches it.

---

## Reference

### Algorithms

All five share the same `{ limit, ttl }` settings, so changing one is a one-line edit.

| Algorithm | Storage per client | Behaviour | Use when |
| --- | --- | --- | --- |
| `token-bucket` (default) | 2 numbers | Allows a burst up to `limit`, then refills steadily | Most APIs |
| `sliding-window` | 2 counters | No double-burst at window edges | Fairness matters, storage is precious |
| `sliding-window-log` | a sorted set | Exact | Strict rules at modest scale |
| `fixed-window` | 1 counter | Up to 2x at a window boundary | Cheapest, huge scale |
| `leaky-bucket` | 2 numbers | Very smooth output | Traffic shaping |

### Response headers

The default `draft-7` compatibility format for a 60-request, one-minute window looks like this.

```text
RateLimit-Limit: 60
RateLimit-Remaining: 41
RateLimit-Reset: 23
RateLimit-Policy: 60;w=60
```

Rejected requests also get `Retry-After: <seconds>`. Use `standardHeaders: 'draft-6'` for `X-RateLimit-*`. With `standardHeaders: 'draft-12'`, the [structured fields](https://www.ietf.org/archive/id/draft-ietf-httpapi-ratelimit-headers-12.html) for this example are `RateLimit-Policy: "shield";q=60;w=60` and `RateLimit: "shield";r=41;t=23`. The policy window stays constant as reset time counts down.

### Errors

Rejections are normal NestJS exceptions (`ShieldRateLimitException` 429, `ShieldBlockedException` 403, `ShieldPayloadException` 413), so your exception filters see them. The body includes `statusCode`, `code`, `message`, `layer` and `retryAfter`. Customise text and codes with `response`.

### Public API

| Export | Use |
| --- | --- |
| `ShieldModule.forEnv / forRoot / forRootAsync` | Register the module |
| `Shield.applyTo(app, config)` | Middleware style registration |
| `ShieldService` | Ban, unban, list bans, record violations, track application failures, resolve IPs |
| `ShieldEngine` | Low-level pipeline (`SHIELD_ENGINE` token) |
| `@RateLimit @SkipShield @Blacklist @Whitelist @SlowDown @MaxPayload @BurstLimit @UserAgentPolicy` | Per-route overrides |
| `MemoryStorage`, `RedisStorage`, `ShieldStorage` | Storage implementations and the interface for your own |
| `ShieldAdmin.isAdminRequest(req)` | Detect dashboard requests in custom guards |
| `KEY_BAN`, `KEY_BAN_COUNT`, `KEY_VIOLATIONS`, `DEFAULT_SKIP_PATHS`, `DEFAULT_PROBE_PATHS` | Constants |

### Bring your own storage

Implement `ShieldStorage` (about 15 small methods) and pass it as `storage: yourAdapter`. Add `scan(prefix, limit)` if you want the dashboard to list bans.

---

## Troubleshooting

**Everyone gets rate limited together, or my own IP shows as the proxy's.**
You are behind a proxy and `trustProxy` is not set. See [Behind a proxy](#behind-a-proxy-do-this-first).

**The dashboard returns 404.**
`SHIELD_DASH` is not exactly `true`, or your proxy does not route the path to the API. With `setGlobalPrefix('api')` the path is `/api/shield/admin`.

**The dashboard shows a configuration error.**
`SHIELD_ADMIN_USER` and `SHIELD_ADMIN_PASSWORD` are both required.

**The server crashes at startup with a path-to-regexp error after I excluded the dashboard from the prefix.**
NestJS 11 and 12 need `'shield/admin/{*path}'`, not `'shield/admin(.*)'`.

**My global auth guard blocks the dashboard.**
See [Use it with a global auth guard](#use-it-with-a-global-auth-guard).

**Scanner hits are not counted.**
`probes` needs `autoBan` and the Express adapter. Hits are only counted for paths with no matching route.

**A ban I made does not show up in the Bans list.**
Update to 1.3.1 or later. Older versions could not list bans when your ioredis client was created with its own `keyPrefix` option. A custom storage also needs a `scan(prefix, limit)` method for the list to work.

**Limits reset when I redeploy.**
You are on memory storage. Use Redis.

**Redis went down and I saw a warning.**
Expected: the shield switched to in-memory counters for that period and recovers on its own. Set `failOpen: false` on the Redis storage if you would rather fail requests.

**Fastify.**
The core guard works on any adapter, but `probes` and the dashboard cookie handling have only been verified on Express.

### Request body size limits

`payload.maxBodyBytes` checks `Content-Length`, raw bytes when available, and string or binary bodies. Parsed objects are never reserialized. Since Nest's body parser runs before guards, the guard check does not prevent the parser from buffering a chunked body first. To enforce a byte limit while parsing (including chunked requests), disable Nest's default parser and configure the Express parsers with the same limit:

```ts
import express from 'express';
import { NestFactory } from '@nestjs/core';
import type { IncomingMessage, ServerResponse } from 'node:http';

const maxBodyBytes = 1_000_000;
const app = await NestFactory.create(AppModule, { bodyParser: false });
const captureRawBody = (request: IncomingMessage, _response: ServerResponse, body: Buffer) => {
  Object.assign(request, { rawBody: body });
};
app.use(express.json({ limit: maxBodyBytes, verify: captureRawBody }));
app.use(express.urlencoded({ extended: true, limit: maxBodyBytes, verify: captureRawBody }));
```

Mount the parsers before the app starts listening. The parsers reject oversized bodies before they reach the guard, and `verify` preserves exact body bytes for the shield's route-level check.

---

## Example

A runnable end-to-end example is in the [example project](https://github.com/Yassinos-coder/nestjs-shield/blob/main/example/README.md).

## Contributing

Bug reports, documentation fixes, and focused pull requests are welcome. Read the [contribution guide](https://github.com/Yassinos-coder/nestjs-shield/blob/main/CONTRIBUTING.md) for development setup, tests, and pull request expectations.

## Publishing (for maintainers)

Publishing is done by hand. Run `npm test`, then `npm login` and `npm publish --access public`.

## Author

Built by [Yassine Castro](https://yassinecastro.com), Full Stack Engineer. Read the [case study](https://yassinecastro.com/projects/nestjs-shield/).

## License

MIT
