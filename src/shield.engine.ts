import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { SHIELD_RUNTIME } from './admin/constants/admin.constants';
import type { ShieldRuntime } from './admin/interfaces';
import { AdminDecisionMapper } from './admin/mappers/admin-decision.mapper';
import { AutoBanCheck } from './checks/auto-ban.check';
import { BlacklistCheck } from './checks/blacklist.check';
import { BurstCheck } from './checks/burst.check';
import { PayloadCheck } from './checks/payload.check';
import { RateLimitCheck } from './checks/rate-limit.check';
import { SlowDownCheck } from './checks/slow-down.check';
import { UserAgentCheck } from './checks/user-agent.check';
import { WhitelistCheck } from './checks/whitelist.check';
import {
  ShieldBlockedException,
  ShieldPayloadException,
  ShieldRateLimitException,
} from './exceptions/shield.exceptions';
import {
  DEFAULT_SKIP_PATHS,
  KEY_BAN,
  KEY_RATE_LIMIT,
  SHIELD_CONFIG,
  SHIELD_STORAGE,
  ShieldLayer,
} from './shield.constants';
import type {
  AnyRequest,
  BanSignal,
  AnyResponse,
  DecoratorOverrides,
  ShieldConfig,
} from './shield.types';
import { routePolicy } from './storage/resilient.storage';
import type { ShieldStorage, TokenBucketResult } from './storage/shield-storage.interface';
import { EventUtil } from './utils/event.util';
import { HeadersUtil } from './utils/headers.util';
import { IpUtil } from './utils/ip.util';
import { PathUtil } from './utils/path.util';
import { UaUtil } from './utils/ua.util';

export interface EngineDecision {
  allowed: boolean;
  delayMs?: number;
  release?: () => Promise<void> | void;
  ip: string;
  exception?: ShieldRateLimitException | ShieldBlockedException | ShieldPayloadException;
}

@Injectable()
export class ShieldEngine {
  private bannerShown = false;
  private proxyHintShown = false;
  private readonly logger = new Logger('Shield');

  constructor(
    @Inject(SHIELD_CONFIG) private readonly config: ShieldConfig,
    @Inject(SHIELD_STORAGE) private readonly storage: ShieldStorage,
    @Optional() @Inject(SHIELD_RUNTIME) private readonly runtime?: ShieldRuntime,
  ) {
    for (const ranges of [config.whitelist?.cidrs, config.blacklist?.cidrs, config.trustedProxies]) {
      if (ranges) IpUtil.compile(ranges);
    }
  }

  getConfig(): ShieldConfig {
    return this.config;
  }

  /** Include live dashboard overrides for decisions outside the route guard. */
  effectiveConfig(): ShieldConfig {
    return this.runtime?.isActive() ? this.runtime.effectiveConfig(this.config) : this.config;
  }

  getStorage(): ShieldStorage {
    return this.storage;
  }

  markBannerShown(): boolean {
    if (this.bannerShown) return false;
    this.bannerShown = true;
    return true;
  }

  resolveIp(req: AnyRequest): string {
    return this.config.ipResolver
      ? this.config.ipResolver(req)
      : IpUtil.resolve(req, this.config.trustProxy, this.config.ipHeader, this.config.trustedProxies);
  }

  isSkippedPath(req: AnyRequest): boolean {
    const patterns = this.config.skipPaths ?? DEFAULT_SKIP_PATHS;
    return patterns.length > 0 && PathUtil.matches(PathUtil.of(req.url), patterns);
  }

  async recordViolation(ip: string, config: ShieldConfig): Promise<void> {
    const durationMs = await AutoBanCheck.recordViolation(this.storage, IpUtil.tracker(ip), config.autoBan,
      () => EventUtil.observe(config, ip, 'auto-ban', 'Ban threshold reached'));
    if (durationMs === null) return;
    EventUtil.emit(this.config.onEvent, { type: 'ban', at: Date.now(), ip, durationMs, source: 'auto' });
  }

  // A route that opts out of auto-ban (`@SkipShield('auto-ban')`) neither checks for a ban nor feeds one: what it rejects is
  // its own business and never counts toward banning the address on other routes.
  private async countViolation(ip: string, config: ShieldConfig, skipSet: ReadonlySet<ShieldLayer>, signal: BanSignal): Promise<void> {
    if (skipSet.has('auto-ban') || !config.autoBan) return;
    const signals: BanSignal[] = config.autoBan.on ?? ['user-agent', 'probe'];
    if (!signals.includes(signal)) return;
    await this.recordViolation(ip, config);
  }

  async run(
    req: AnyRequest,
    res: AnyResponse,
    overrides: DecoratorOverrides = {},
  ): Promise<EngineDecision> {
    if (this.isSkippedPath(req)) return { allowed: true, ip: '' };

    const runtime = this.runtime?.isActive() ? this.runtime : undefined;
    const config = this.effectiveConfig();

    const policy = overrides.rateLimit?.failPolicy ?? config.rateLimit?.failPolicy;
    const evaluate = () => this.evaluate(req, res, overrides, config, runtime !== undefined);
    const decision = await (policy ? routePolicy.run(policy, evaluate) : evaluate());
    runtime?.record(req, res, AdminDecisionMapper.fromEngine(decision));
    return decision;
  }

  private async evaluate(
    req: AnyRequest,
    res: AnyResponse,
    overrides: DecoratorOverrides,
    config: ShieldConfig,
    checkManualBans: boolean,
  ): Promise<EngineDecision> {
    if (config.enabled === false) return { allowed: true, ip: checkManualBans ? this.resolveIp(req) : '' };

    const ip = this.resolveIp(req);
    const tracker = IpUtil.tracker(ip);
    this.hintBehindProxy(req, ip);

    if (overrides.skip === true) return { allowed: true, ip };
    const skipSet = new Set<ShieldLayer>(Array.isArray(overrides.skip) ? overrides.skip : []);

    const whitelist = this.merge(config.whitelist, overrides.whitelist);
    if (!skipSet.has('whitelist')) {
      const wl = WhitelistCheck.run(ip, whitelist);
      if (wl.allowed && wl.layer === 'whitelist' && !EventUtil.observe(config, ip, 'whitelist', 'Would exempt address')) return { allowed: true, ip };
    }

    const blacklist = this.merge(config.blacklist, overrides.blacklist);
    if (!skipSet.has('blacklist')) {
      const bl = BlacklistCheck.run(ip, blacklist);
      if (!bl.allowed && !EventUtil.observe(config, ip, 'blacklist', bl.reason ?? 'Rejected')) {
        await this.countViolation(ip, config, skipSet, 'blacklist');
        this.notifyReject(req, res, ip, bl.layer ?? 'blacklist', bl.reason ?? 'blocked', bl.status ?? 403);
        return {
          allowed: false,
          ip,
          exception: new ShieldBlockedException({
            message: config.response?.blocked403?.message ?? bl.reason ?? 'Forbidden',
            code: config.response?.blocked403?.code,
            layer: 'blacklist',
            status: bl.status,
          }),
        };
      }
    }

    const rateLimit = this.mergeRateLimit(config, overrides);
    let consumed: TokenBucketResult | undefined;
    if (!skipSet.has('auto-ban')) {
      // Fuse the default pipeline only when no earlier layer could reject before charging the bucket.
      const atomic = this.storage.checkBanAndConsume;
      let expiry: string | undefined;
      if (atomic && (config.autoBan || checkManualBans) && rateLimit && !skipSet.has('rate-limit')
        && !rateLimit.skip && (!rateLimit.keyBy || rateLimit.keyBy === 'ip')
        && (rateLimit.algorithm ?? 'token-bucket') === 'token-bucket'
        && !(overrides.userAgent ?? config.userAgent) && !(overrides.maxPayload ?? config.payload)
        && !(overrides.burst ?? config.burst)) {
        const result = await atomic.call(this.storage, `${KEY_BAN}:${tracker}`,
          `${KEY_RATE_LIMIT}:token-bucket:${tracker}`, rateLimit.limit, rateLimit.ttl);
        if (typeof result === 'string') expiry = result;
        else consumed = result;
      }
      const ab = consumed ? { allowed: true } : await AutoBanCheck.check(
        this.storage, tracker, config.autoBan, checkManualBans, expiry,
      );
      if (!ab.allowed && !EventUtil.observe(config, ip, 'auto-ban', ab.reason ?? 'Rejected')) {
        if (ab.retryAfterMs) HeadersUtil.writeRetryAfter(res, ab.retryAfterMs);
        this.notifyReject(req, res, ip, 'auto-ban', ab.reason ?? 'banned', ab.status ?? 403, ab.retryAfterMs);
        return {
          allowed: false,
          ip,
          exception: new ShieldBlockedException({
            message: config.response?.blocked403?.message ?? ab.reason ?? 'Forbidden',
            code: config.response?.blocked403?.code,
            layer: 'auto-ban',
            retryAfter: ab.retryAfterMs ? Math.ceil(ab.retryAfterMs / 1000) : undefined,
          }),
        };
      }
    }

    const ua = UaUtil.extract(req.headers);
    const userAgent = (overrides.userAgent ?? config.userAgent) as
      | ShieldConfig['userAgent']
      | undefined;
    if (!skipSet.has('user-agent')) {
      const uaOut = UserAgentCheck.run(ua, userAgent);
      if (!uaOut.allowed && !EventUtil.observe(config, ip, 'user-agent', uaOut.reason ?? 'Rejected')) {
        await this.countViolation(ip, config, skipSet, 'user-agent');
        this.notifyReject(req, res, ip, 'user-agent', uaOut.reason ?? 'blocked', 403);
        return {
          allowed: false,
          ip,
          exception: new ShieldBlockedException({
            message: config.response?.blocked403?.message ?? uaOut.reason ?? 'Forbidden',
            code: config.response?.blocked403?.code,
            layer: 'user-agent',
          }),
        };
      }
    }

    const payload = (overrides.maxPayload ?? config.payload) as
      | ShieldConfig['payload']
      | undefined;
    if (!skipSet.has('payload')) {
      const pl = PayloadCheck.run(req, payload);
      if (!pl.allowed && !EventUtil.observe(config, ip, 'payload', pl.reason ?? 'Rejected')) {
        this.notifyReject(req, res, ip, 'payload', pl.reason ?? 'too large', pl.status ?? 413);
        return {
          allowed: false,
          ip,
          exception: new ShieldPayloadException({
            message: config.response?.payload413?.message ?? pl.reason ?? 'Payload too large',
            code: config.response?.payload413?.code,
            layer: 'payload',
            status: pl.status,
          }),
        };
      }
    }

    let release: (() => Promise<void> | void) | undefined;
    const burst = (overrides.burst ?? config.burst) as ShieldConfig['burst'];
    if (!skipSet.has('burst') && burst) {
      const burstOut = await BurstCheck.check(this.storage, tracker, burst);
      if (!burstOut.allowed && !EventUtil.observe(config, ip, 'burst', burstOut.reason ?? 'Rejected')) {
        this.notifyReject(req, res, ip, 'burst', burstOut.reason ?? 'too many concurrent', 429);
        return {
          allowed: false,
          ip,
          exception: new ShieldRateLimitException({
            message: config.response?.rateLimit429?.message ?? burstOut.reason ?? 'Too many concurrent requests',
            code: config.response?.rateLimit429?.code,
            layer: 'burst',
          }),
        };
      }
      release = burstOut.release;
    }

    try {
      let rateLimitTtl = 0;
      if (!skipSet.has('rate-limit') && rateLimit) {
        const rl = await RateLimitCheck.check(this.storage, req, tracker, rateLimit, consumed);
        rateLimitTtl = rateLimit.ttl;
        if (rateLimit.headers !== false) {
          HeadersUtil.writeRateLimit(
            res,
            rateLimit.standardHeaders ?? 'draft-7',
            rl.limit,
            rl.remaining,
            rl.resetMs,
            rateLimit.ttl,
          );
        }
        if (!rl.allowed && !EventUtil.observe(config, ip, 'rate-limit', rl.reason ?? 'Rejected')) {
          if (config.response?.rateLimit429?.includeRetryAfter !== false && rl.retryAfterMs) {
            HeadersUtil.writeRetryAfter(res, rl.retryAfterMs);
          }
          await this.countViolation(ip, config, skipSet, 'rate-limit');
          if (release) await this.releaseBurst(release);
          this.notifyReject(req, res, ip, 'rate-limit', rl.reason ?? 'rate limited', 429, rl.retryAfterMs);
          return {
            allowed: false,
            ip,
            exception: new ShieldRateLimitException({
              message: config.response?.rateLimit429?.message ?? rl.reason ?? 'Too many requests',
              code: config.response?.rateLimit429?.code,
              layer: 'rate-limit',
              retryAfter: rl.retryAfterMs ? Math.ceil(rl.retryAfterMs / 1000) : undefined,
            }),
          };
        }
      }

      let delayMs: number | undefined;
      const slowDown = (overrides.slowDown ?? config.slowDown) as ShieldConfig['slowDown'];
      if (!skipSet.has('slow-down') && slowDown) {
        const sd = await SlowDownCheck.check(
          this.storage,
          tracker,
          rateLimitTtl || 60_000,
          slowDown,
        );
        if (sd.delayMs && sd.delayMs > 0 && !EventUtil.observe(config, ip, 'slow-down', `Delay ${sd.delayMs}ms`)) {
          delayMs = sd.delayMs;
        }
      }

      return { allowed: true, ip, delayMs, release };
    } catch (err) {
      if (release) await this.releaseBurst(release);
      throw err;
    }
  }

  private async releaseBurst(release: () => Promise<void> | void): Promise<void> {
    try {
      await release();
    } catch (error) {
      this.logger.warn(
        `Could not release burst slot: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private merge<T extends object>(
    base: T | undefined,
    override: T | undefined,
  ): T | undefined {
    if (!base && !override) return undefined;
    if (!base) return override;
    if (!override) return base;
    return { ...base, ...override };
  }

  private mergeRateLimit(
    config: ShieldConfig,
    overrides: DecoratorOverrides,
  ): ShieldConfig['rateLimit'] {
    if (!config.rateLimit && !overrides.rateLimit) return undefined;
    if (overrides.rateLimit) {
      return { ...config.rateLimit, ...overrides.rateLimit };
    }
    return config.rateLimit;
  }

  private notifyReject(
    req: AnyRequest,
    res: AnyResponse,
    ip: string,
    layer: ShieldLayer,
    reason: string,
    status: number,
    retryAfterMs?: number,
  ): void {
    EventUtil.emit(this.config.onEvent, {
      type: 'reject',
      at: Date.now(),
      ip,
      layer,
      reason,
      status,
      method: req.method ?? 'GET',
      path: PathUtil.of(req.url),
    });
    const hook = this.config.response?.onReject;
    if (!hook) return;
    try {
      hook(req, res, { ip, layer, reason, status, retryAfterMs });
    } catch {
      // observability hook must never break the pipeline
    }
  }

  private hintBehindProxy(req: AnyRequest, ip: string): void {
    if (this.proxyHintShown) return;
    if (this.config.trustProxy || this.config.ipResolver || this.config.ipHeader) return;
    if (!IpUtil.isPrivate(ip)) return;
    const forwarded = req.headers['x-forwarded-for'] ?? req.headers['cf-connecting-ip'];
    if (!forwarded) return;
    this.proxyHintShown = true;
    this.logger.warn(
      `Requests are arriving through a proxy (${ip}) but trustProxy is not set, so every visitor shares one rate limit. ` +
        `Configure trustedProxies and your ingress header or verified proxy hop count.`,
    );
  }
}
