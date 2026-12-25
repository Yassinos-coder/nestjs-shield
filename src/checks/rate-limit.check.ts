import { FixedWindow } from '../algorithms/fixed-window';
import { LeakyBucket } from '../algorithms/leaky-bucket';
import { SlidingWindowCounter } from '../algorithms/sliding-window-counter';
import { SlidingWindowLog } from '../algorithms/sliding-window-log';
import { TokenBucket } from '../algorithms/token-bucket';
import { KEY_RATE_LIMIT } from '../shield.constants';
import type { ShieldStorage, TokenBucketResult } from '../storage/shield-storage.interface';
import type {
  AnyRequest,
  CheckOutcome,
  RateLimitConfig,
} from '../shield.types';
import { KeyUtil } from '../utils/key.util';

export class RateLimitCheck {
  static async check(
    storage: ShieldStorage,
    req: AnyRequest,
    ip: string,
    config: RateLimitConfig,
    consumed?: TokenBucketResult,
  ): Promise<CheckOutcome & { limit: number; remaining: number; resetMs: number }> {
    if (consumed) return RateLimitCheck.outcome(consumed);
    if (config.skip && config.skip(req)) {
      return {
        allowed: true,
        limit: config.limit,
        remaining: config.limit,
        resetMs: 0,
      };
    }

    if (typeof config.keyBy === 'object') {
      const ceiling = await RateLimitCheck.consume(storage, 'ceiling:' + ip, {
        ...config, limit: config.ipLimit ?? config.limit,
      });
      if (!ceiling.allowed) return ceiling;
      const tracker = KeyUtil.fromRequest(req, ip, config.keyBy);
      if (tracker === ip) return ceiling;
      const header = await RateLimitCheck.consume(storage, tracker, config);
      return header.allowed && ceiling.remaining < header.remaining ? ceiling : header;
    }
    const tracker = KeyUtil.fromRequest(req, ip, config.keyBy);
    const budget = typeof config.keyBy === 'function' && tracker ? config.limitFor?.(req) : undefined;
    const limit = budget && Number.isSafeInteger(budget) && budget > 0 ? budget : config.limit;
    return RateLimitCheck.consume(storage, tracker || ip, { ...config, limit });
  }

  private static async consume(storage: ShieldStorage, tracker: string, config: RateLimitConfig) {
    const algo = config.algorithm ?? 'token-bucket';
    const key = `${KEY_RATE_LIMIT}:${algo}:${tracker}`;

    let result: { allowed: boolean; remaining?: number; count?: number; resetMs: number; limit: number };
    switch (algo) {
      case 'token-bucket':
        result = await TokenBucket.check(storage, key, config.limit, config.ttl);
        break;
      case 'sliding-window':
        result = await SlidingWindowCounter.check(storage, key, config.limit, config.ttl);
        break;
      case 'sliding-window-log':
        result = await SlidingWindowLog.check(storage, key, config.limit, config.ttl);
        break;
      case 'fixed-window':
        result = await FixedWindow.check(storage, key, config.limit, config.ttl);
        break;
      case 'leaky-bucket':
        result = await LeakyBucket.check(storage, key, config.limit, config.ttl);
        break;
      default:
        result = await TokenBucket.check(storage, key, config.limit, config.ttl);
    }

    return RateLimitCheck.outcome(result);
  }

  private static outcome(result: { allowed: boolean; remaining?: number; count?: number; resetMs: number; limit: number }) {
    const remaining =
      'remaining' in result && result.remaining !== undefined
        ? result.remaining
        : Math.max(0, result.limit - (result.count ?? 0));

    return {
      allowed: result.allowed,
      layer: 'rate-limit' as const,
      status: result.allowed ? undefined : 429,
      reason: result.allowed ? undefined : 'Rate limit exceeded',
      retryAfterMs: result.allowed ? undefined : result.resetMs,
      limit: result.limit,
      remaining,
      resetMs: result.resetMs,
    };
  }
}
