import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { AutoBanCheck } from './checks/auto-ban.check';
import { KEY_BAN, KEY_BAN_COUNT, KEY_VIOLATIONS, SHIELD_CONFIG, SHIELD_STORAGE } from './shield.constants';
import type { AnyRequest, FailureRule, ShieldBanList, ShieldConfig } from './shield.types';
import type { ShieldStorage } from './storage/shield-storage.interface';
import { EventUtil } from './utils/event.util';
import { IpUtil } from './utils/ip.util';

const MAX_BAN_SCAN = 1_000;

@Injectable()
export class ShieldService {
  constructor(
    @Inject(SHIELD_CONFIG) private readonly config: ShieldConfig,
    @Inject(SHIELD_STORAGE) private readonly storage: ShieldStorage,
  ) {}

  resolveIp(req: AnyRequest): string {
    return this.config.ipResolver
      ? this.config.ipResolver(req)
      : IpUtil.resolve(req, this.config.trustProxy, this.config.ipHeader, this.config.trustedProxies);
  }

  /** Count an application failure in a fixed window, without creating an IP ban. */
  async recordFailure(key: string, rule: FailureRule) {
    this.validateRule(rule);
    const result = await this.storage.increment(`shield:failure:${key}`, rule.window);
    return { ...result, blocked: result.count >= rule.threshold };
  }

  /** Check the current application rule without incrementing it. */
  async isBlocked(key: string, rule: FailureRule): Promise<boolean> {
    this.validateRule(rule);
    return Number(await this.storage.get(`shield:failure:${key}`)) >= rule.threshold;
  }

  /** Clear an application failure counter after successful verification. */
  async clearFailure(key: string): Promise<void> {
    await this.storage.delete(`shield:failure:${key}`);
  }

  private validateRule(rule: FailureRule): void {
    if (![rule.threshold, rule.window].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new BadRequestException('Failure threshold and window must be positive integers');
    }
  }

  async isBanned(ip: string): Promise<boolean> {
    const raw = await this.storage.get(`${KEY_BAN}:${IpUtil.tracker(ip)}`);
    return raw !== null && Number(raw) > Date.now();
  }

  async listBans(): Promise<ShieldBanList> {
    if (typeof this.storage.scan !== 'function') return { supported: false, bans: [] };
    const keys = await this.storage.scan(`${KEY_BAN}:`, MAX_BAN_SCAN);
    const bans: ShieldBanList['bans'] = [];
    for (const key of keys) {
      const raw = await this.storage.get(key);
      const expiresAt = Number(raw);
      if (!raw || !(expiresAt > Date.now())) continue;
      bans.push({ ip: key.slice(KEY_BAN.length + 1), expiresAt });
    }
    bans.sort((a, b) => a.expiresAt - b.expiresAt);
    return { supported: true, bans };
  }

  async ban(ip: string, durationMs: number): Promise<void> {
    await this.storage.set(`${KEY_BAN}:${IpUtil.tracker(ip)}`, String(Date.now() + durationMs), durationMs);
    EventUtil.emit(this.config.onEvent, { type: 'ban', at: Date.now(), ip, durationMs, source: 'manual' });
  }

  async unban(ip: string): Promise<void> {
    await this.storage.delete(`${KEY_BAN}:${IpUtil.tracker(ip)}`);
    await this.storage.delete(`${KEY_BAN_COUNT}:${IpUtil.tracker(ip)}`);
    await this.storage.delete(`${KEY_VIOLATIONS}:${IpUtil.tracker(ip)}`);
    EventUtil.emit(this.config.onEvent, { type: 'unban', at: Date.now(), ip });
  }

  async recordViolation(ip: string, source: 'auto' | 'probe' = 'auto', config = this.config): Promise<boolean> {
    if (source === 'probe') {
      if (IpUtil.matches(ip, config.whitelist?.ips, config.whitelist?.cidrs)) return false;
      if (config.autoBan?.on && !config.autoBan.on.includes('probe')) return false;
      if (EventUtil.observe(config, ip, 'probe', 'Scanner path returned 404')) return false;
    }
    const durationMs = await AutoBanCheck.recordViolation(this.storage, IpUtil.tracker(ip), config.autoBan,
      () => EventUtil.observe(config, ip, 'auto-ban', 'Ban threshold reached'));
    if (durationMs === null) return false;
    EventUtil.emit(this.config.onEvent, { type: 'ban', at: Date.now(), ip, durationMs, source });
    return true;
  }
}
