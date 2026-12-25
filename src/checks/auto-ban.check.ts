import { DEFAULT_MAX_BAN_DURATION_MS, KEY_BAN, KEY_BAN_COUNT, KEY_VIOLATIONS } from '../shield.constants';
import type { ShieldStorage } from '../storage/shield-storage.interface';
import type { AutoBanConfig, CheckOutcome } from '../shield.types';

export class AutoBanCheck {
  static async check(
    storage: ShieldStorage,
    ip: string,
    config?: AutoBanConfig,
    checkManualBans = false,
    knownExpiry?: string,
  ): Promise<CheckOutcome> {
    if (!config && !checkManualBans) return { allowed: true };
    const banKey = `${KEY_BAN}:${ip}`;
    const raw = knownExpiry ?? await storage.get(banKey);
    if (!raw) return { allowed: true };

    const expiresAt = Number(raw);
    const remaining = Math.max(0, expiresAt - Date.now());
    if (remaining <= 0) return { allowed: true };
    return {
      allowed: false,
      layer: 'auto-ban',
      status: 403,
      reason: 'IP temporarily banned for repeated violations',
      retryAfterMs: remaining,
    };
  }

  static async recordViolation(
    storage: ShieldStorage,
    ip: string,
    config?: AutoBanConfig,
    observe?: () => boolean,
  ): Promise<number | null> {
    if (!config) return null;
    const violationsKey = `${KEY_VIOLATIONS}:${ip}`;
    const { count } = await storage.increment(violationsKey, config.window);
    // The counter is atomic, so only one of many simultaneous violations sees the threshold itself. The others must not
    // ban again: each extra ban doubled the next one.
    if (count !== config.threshold) return null;
    if (observe?.()) return null;
    // Requests already past the ban check can fill a fresh counter while the ban is being written.
    if (await storage.get(`${KEY_BAN}:${ip}`)) return null;

    const banCountKey = `${KEY_BAN_COUNT}:${ip}`;
    const banCountResult = await storage.increment(banCountKey, config.banDuration * 16);
    const exponent = Math.min(Math.max(0, banCountResult.count - 1), 30);
    const escalation = config.escalate === false ? 1 : Math.pow(2, exponent);
    const computed = config.banDuration * escalation;
    const ceiling = config.maxBanDuration ?? Math.max(config.banDuration, DEFAULT_MAX_BAN_DURATION_MS);
    const duration = Math.min(computed, ceiling);
    const expiresAt = Date.now() + duration;
    await storage.set(`${KEY_BAN}:${ip}`, String(expiresAt), duration);
    await storage.delete(violationsKey);
    return duration;
  }
}
