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
  SHIELD_CONFIG,
  SHIELD_STORAGE,
  ShieldLayer,
} from './shield.constants';
import type {
  AnyRequest,
  AnyResponse,
  DecoratorOverrides,
  ShieldConfig,
} from './shield.types';
import type { ShieldStorage } from './storage/shield-storage.interface';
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
  ) {}

  getConfig(): ShieldConfig {
    return this.config;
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
      : IpUtil.resolve(req, this.config.trustProxy, this.config.ipHeader);
  }

  isSkippedPath(req: AnyRequest): boolean {
    const patterns = this.config.skipPaths ?? DEFAULT_SKIP_PATHS;
    return patterns.length > 0 && PathUtil.matches(PathUtil.of(req.url), patterns);
  }

  async recordViolation(ip: string, config: ShieldConfig): Promise<void> {
    const durationMs = await AutoBanCheck.recordViolation(this.storage, ip, config.autoBan);
    if (durationMs === null) return;
    EventUtil.emit(this.config.onEvent, { type: 'ban', at: Date.now(), ip, durationMs, source: 'auto' });
  }

  // A route that opts out of auto-ban (`@SkipShield('auto-ban')`) neither checks for a ban nor feeds one: what it rejects is
  // its own business and never counts toward banning the address on other routes.
  private async countViolation(ip: string, config: ShieldConfig, skipSet: ReadonlySet<ShieldLayer>): Promise<void> {
    if (skipSet.has('auto-ban')) return;
    await this.recordViolation(ip, config);
  }

  async run(
    req: AnyRequest,
    res: AnyResponse,
    overrides: DecoratorOverrides = {},
  ): Promise<EngineDecision> {
    if (this.isSkippedPath(req)) return { allowed: true, ip: '' };

    const runtime = this.runtime?.isActive() ? this.runtime : undefined;
    const config = runtime ? runtime.effectiveConfig(this.config) : this.config;

    const decision = await this.evaluate(req, res, overrides, config, runtime !== undefined);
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
    this.hintBehindProxy(req, ip);

    if (overrides.skip === true) return { allowed: true, ip };
    const skipSet = new Set<ShieldLayer>(Array.isArray(overrides.skip) ? overrides.skip : []);

    const whitelist = this.merge(config.whitelist, overrides.whitelist);
    if (!skipSet.has('whitelist')) {
      const wl = WhitelistCheck.run(ip, whitelist);
      if (wl.allowed && wl.layer === 'whitelist') return { allowed: true, ip };
    }

    const blacklist = this.merge(config.blacklist, overrides.blacklist);
    if (!skipSet.has('blacklist')) {
      const bl = BlacklistCheck.run(ip, blacklist);
      if (!bl.allowed) {
        await this.countViolation(ip, config, skipSet);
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

    if (!skipSet.has('auto-ban')) {
      const ab = await AutoBanCheck.check(this.storage, ip, config.autoBan, checkManualBans);
      if (!ab.allowed) {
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
      if (!uaOut.allowed) {
        await this.countViolation(ip, config, skipSet);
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
      if (!pl.allowed) {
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
      const burstOut = await BurstCheck.check(this.storage, ip, burst);
      if (!burstOut.allowed) {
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
      const rateLimit = this.mergeRateLimit(config, overrides);
      let rateLimitTtl = 0;
      if (!skipSet.has('rate-limit') && rateLimit) {
        const rl = await RateLimitCheck.check(this.storage, req, ip, rateLimit);
        rateLimitTtl = rateLimit.ttl;
        if (rateLimit.headers !== false) {
          HeadersUtil.writeRateLimit(
            res,
            rateLimit.standardHeaders ?? 'draft-7',
            rl.limit,
            rl.remaining,
            rl.resetMs,
          );
        }
        if (!rl.allowed) {
          if (config.response?.rateLimit429?.includeRetryAfter !== false && rl.retryAfterMs) {
            HeadersUtil.writeRetryAfter(res, rl.retryAfterMs);
          }
          await this.countViolation(ip, config, skipSet);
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
          ip,
          rateLimitTtl || 60_000,
          slowDown,
        );
        if (sd.delayMs && sd.delayMs > 0) delayMs = sd.delayMs;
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
      return { ...(config.rateLimit ?? {}), ...overrides.rateLimit };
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
        `Set trustProxy: 'cloudflare' (Cloudflare, Railway, Render) or trustProxy: 1 (one proxy hop).`,
    );
  }
}
