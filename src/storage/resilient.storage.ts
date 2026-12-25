import { AsyncLocalStorage } from 'node:async_hooks';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { MemoryStorage } from './memory.storage';
import type {
  CounterResult,
  ShieldStorage,
  TokenBucketResult,
  WindowResult,
} from './shield-storage.interface';
import type { ShieldEvent } from '../shield.types';
import { EventUtil } from '../utils/event.util';

export const routePolicy = new AsyncLocalStorage<'open' | 'closed'>();

const WARN_EVERY_MS = 30_000;

export interface ResilientStorageOptions {
  failOpen: boolean;
  commandTimeout?: number;
  circuitBreakMs?: number;
  instanceCount?: number;
  onDispose?: () => Promise<void>;
  onEvent?: (event: ShieldEvent) => void;
}

export class ResilientStorage implements ShieldStorage {
  private readonly logger = new Logger('ShieldStorage');
  private readonly fallback = new MemoryStorage();
  private retryAt = 0;
  private probing = false;
  private readonly pending = new Map<string, string>();
  private readonly instances: number;
  private readonly pruneTimer: NodeJS.Timeout;
  private lastWarning = 0;
  private usingFallback = false;

  constructor(
    private readonly primary: ShieldStorage,
    private readonly options: ResilientStorageOptions,
  ) {
    this.instances = Math.max(1, Math.floor(options.instanceCount || 1));
    this.pruneTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, expiry] of this.pending) if (Number(expiry) <= now) this.pending.delete(key);
    }, 30000);
    this.pruneTimer.unref();
  }

  private budget(storage: ShieldStorage, limit: number): number {
    return storage === this.primary ? limit : Math.max(1, Math.floor(limit / this.instances));
  }

  async checkBanAndConsume(banKey: string, key: string, capacity: number, ttlMs: number): Promise<string | TokenBucketResult> {
    const result = await this.guard('checkBanAndConsume', async storage => {
      if (storage.checkBanAndConsume) return storage.checkBanAndConsume(banKey, key, capacity, ttlMs);
      const expiry = await storage.get(banKey);
      if (expiry && Number(expiry) > Date.now()) return expiry;
      const budget = this.budget(storage, capacity);
      return storage.consumeToken(key, budget, budget / ttlMs);
    });
    if (!this.usingFallback) await this.cacheBan(banKey, typeof result === 'string' ? result : null);
    return result;
  }

  increment(key: string, ttlMs: number, by?: number): Promise<CounterResult> {
    return this.guard('increment', (s) => s.increment(key, ttlMs, by), key.startsWith('shield:admin:'));
  }

  consumeToken(key: string, capacity: number, refillPerMs: number, cost?: number): Promise<TokenBucketResult> {
    return this.guard('consumeToken', (s) => s.consumeToken(key, this.budget(s, capacity), refillPerMs * this.budget(s, capacity) / capacity, cost));
  }

  fixedWindow(key: string, ttlMs: number, limit: number): Promise<WindowResult> {
    return this.guard('fixedWindow', (s) => s.fixedWindow(key, ttlMs, this.budget(s, limit)));
  }

  slidingWindowCounter(key: string, ttlMs: number, limit: number): Promise<WindowResult> {
    return this.guard('slidingWindowCounter', (s) => s.slidingWindowCounter(key, ttlMs, this.budget(s, limit)));
  }

  slidingWindowLog(key: string, ttlMs: number, limit: number, now?: number): Promise<WindowResult> {
    return this.guard('slidingWindowLog', (s) => s.slidingWindowLog(key, ttlMs, this.budget(s, limit), now));
  }

  leakyBucket(key: string, capacity: number, leakPerMs: number): Promise<TokenBucketResult> {
    return this.guard('leakyBucket', (s) => s.leakyBucket(key, this.budget(s, capacity), leakPerMs * this.budget(s, capacity) / capacity));
  }

  async get(key: string): Promise<string | null> {
    const value = await this.guard('get', s => s.get(key), key.startsWith('shield:admin:'));
    if (key.startsWith('shield:ban:') && !this.usingFallback) await this.cacheBan(key, value);
    return value;
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    await this.guard('set', async s => {
      await s.set(key, value, ttlMs);
      if (!key.startsWith('shield:ban:')) return;
      if (s === this.fallback) this.pending.set(key, value);
      else await this.cacheBan(key, value);
    }, key.startsWith('shield:admin:'));
  }

  async delete(key: string): Promise<void> {
    // A local-only unban would silently disappear after recovery.
    const ban = key.startsWith('shield:ban:');
    await this.guard('delete', s => s.delete(key), ban || key.startsWith('shield:admin:'));
    if (ban) await this.fallback.delete(key);
  }

  private async cacheBan(key: string, value: string | null): Promise<void> {
    if (!value || Number(value) <= Date.now()) return this.fallback.delete(key);
    await this.fallback.set(key, value, Math.min(60000, Number(value) - Date.now()));
  }

  scan(prefix: string, limit: number): Promise<string[]> {
    return this.guard('scan', (s) => (s.scan ? s.scan(prefix, limit) : Promise.resolve([])));
  }

  incrementConcurrent(key: string): Promise<number> {
    return this.guard('incrementConcurrent', (s) => s.incrementConcurrent(key));
  }

  decrementConcurrent(key: string): Promise<number> {
    return this.guard('decrementConcurrent', (s) => s.decrementConcurrent(key));
  }

  refreshConcurrent(key: string, ttlMs: number): Promise<void> {
    return this.guard('refreshConcurrent', (s) => s.refreshConcurrent?.(key, ttlMs) ?? Promise.resolve());
  }

  async dispose(): Promise<void> {
    clearInterval(this.pruneTimer);
    this.pending.clear();
    await this.primary.dispose?.();
    await this.fallback.dispose?.();
    await this.options.onDispose?.();
  }

  private async deadline<T>(operation: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ServiceUnavailableException('Redis command timed out')),
            this.options.commandTimeout ?? 100);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async replay(): Promise<void> {
    for (const [key, expiry] of this.pending) {
      const ttl = Number(expiry) - Date.now();
      if (ttl > 0) {
        if (this.primary.extendBan) await this.primary.extendBan(key, expiry);
        else if (Number(await this.primary.get(key)) < Number(expiry)) {
          await this.primary.set(key, expiry, ttl);
        }
      }
      if (this.pending.get(key) === expiry) this.pending.delete(key);
    }
  }

  private async guard<T>(
    operation: string,
    run: (storage: ShieldStorage) => Promise<T>,
    strict = false,
  ): Promise<T> {
    const open = !strict && (routePolicy.getStore() ?? (this.options.failOpen ? 'open' : 'closed')) === 'open';
    const fallback = () => {
      if (!open) throw new ServiceUnavailableException('Shield storage unavailable');
      return run(this.fallback);
    };
    if (Date.now() < this.retryAt || this.probing) return fallback();
    const probe = this.retryAt !== 0 || this.pending.size > 0;
    if (probe) this.probing = true;
    try {
      if (this.pending.size) await this.deadline(() => this.replay());
      const value = await this.deadline(() => run(this.primary));
      this.retryAt = 0;
      if (this.usingFallback) {
        this.usingFallback = false;
        EventUtil.emit(this.options.onEvent, { type: 'storage-recovered', at: Date.now() });
      }
      return value;
    } catch (error) {
      this.retryAt = Date.now() + (this.options.circuitBreakMs ?? 2000);
      if (!open) throw new ServiceUnavailableException('Shield storage unavailable');
      this.warn(error);
      if (!this.usingFallback) {
        this.usingFallback = true;
        EventUtil.emit(this.options.onEvent, {
          type: 'storage-fallback',
          at: Date.now(),
          operation,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return fallback();
    } finally {
      if (probe) this.probing = false;
    }
  }

  private warn(error: unknown): void {
    const now = Date.now();
    if (now - this.lastWarning < WARN_EVERY_MS) return;
    this.lastWarning = now;
    this.logger.warn(
      `Storage unreachable (${error instanceof Error ? error.message : String(error)}); using in-memory counters until it recovers`,
    );
  }
}
