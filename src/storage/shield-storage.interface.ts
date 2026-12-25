export interface CounterResult {
  count: number;
  expiresAt: number;
}

export interface TokenBucketResult {
  allowed: boolean;
  remaining: number;
  resetMs: number;
  limit: number;
}

export interface WindowResult {
  count: number;
  allowed: boolean;
  resetMs: number;
  limit: number;
}

export interface ShieldStorage {
  /** Optional atomic hot path. A string is the active ban expiry in Unix ms. */
  checkBanAndConsume?(banKey: string, key: string, capacity: number, ttlMs: number): Promise<string | TokenBucketResult>;
  /** Replay a local ban without shortening a longer ban from another instance. */
  extendBan?(key: string, expiry: string): Promise<void>;
  increment(key: string, ttlMs: number, by?: number): Promise<CounterResult>;

  consumeToken(
    key: string,
    capacity: number,
    refillPerMs: number,
    cost?: number,
  ): Promise<TokenBucketResult>;

  fixedWindow(key: string, ttlMs: number, limit: number): Promise<WindowResult>;

  slidingWindowCounter(
    key: string,
    ttlMs: number,
    limit: number,
  ): Promise<WindowResult>;

  slidingWindowLog(
    key: string,
    ttlMs: number,
    limit: number,
    now?: number,
  ): Promise<WindowResult>;

  leakyBucket(
    key: string,
    capacity: number,
    leakPerMs: number,
  ): Promise<TokenBucketResult>;

  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
  scan?(prefix: string, limit: number): Promise<string[]>;

  incrementConcurrent(key: string): Promise<number>;
  decrementConcurrent(key: string): Promise<number>;
  refreshConcurrent?(key: string, ttlMs: number): Promise<void>;

  dispose?(): Promise<void> | void;
}
