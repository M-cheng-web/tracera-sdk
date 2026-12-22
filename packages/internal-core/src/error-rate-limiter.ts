export type ErrorRateLimiterOptions = Readonly<{
  windowMs?: number;
  maxPerKey?: number;
  maxTotal?: number;
  maxTrackedKeys?: number;
}>;

const DEFAULT_WINDOW_MS = 10_000;
const DEFAULT_MAX_PER_KEY = 3;
const DEFAULT_MAX_TOTAL = 30;
const DEFAULT_MAX_TRACKED_KEYS = 64;

/**
 * Local-only error storm protector: enforces a bounded sliding window per
 * error key plus a global burst cap so infinite error loops never exhaust
 * a project's daily event quota. Emits zero protocol multiplier fields.
 */
export class ErrorRateLimiter {
  readonly #windowMs: number;
  readonly #maxPerKey: number;
  readonly #maxTotal: number;
  readonly #maxTrackedKeys: number;
  readonly #keyHits = new Map<string, number[]>();
  readonly #globalHits: number[] = [];
  #droppedCount = 0;

  constructor(options: ErrorRateLimiterOptions = {}) {
    this.#windowMs = Math.max(1_000, options.windowMs ?? DEFAULT_WINDOW_MS);
    this.#maxPerKey = Math.max(1, options.maxPerKey ?? DEFAULT_MAX_PER_KEY);
    this.#maxTotal = Math.max(1, options.maxTotal ?? DEFAULT_MAX_TOTAL);
    this.#maxTrackedKeys = Math.max(8, options.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS);
  }

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.#windowMs;
    while (this.#globalHits.length > 0 && this.#globalHits[0]! <= cutoff) {
      this.#globalHits.shift();
    }
    if (this.#globalHits.length >= this.#maxTotal) {
      this.#droppedCount += 1;
      return false;
    }

    const normalizedKey = key.slice(0, 240);
    let timestamps = this.#keyHits.get(normalizedKey);
    if (timestamps) {
      while (timestamps.length > 0 && timestamps[0]! <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length >= this.#maxPerKey) {
        this.#droppedCount += 1;
        return false;
      }
    } else {
      if (this.#keyHits.size >= this.#maxTrackedKeys) {
        const oldestKey = this.#keyHits.keys().next().value;
        if (oldestKey !== undefined) this.#keyHits.delete(oldestKey);
      }
      timestamps = [];
      this.#keyHits.set(normalizedKey, timestamps);
    }

    timestamps.push(now);
    this.#globalHits.push(now);
    return true;
  }

  get dropped(): number {
    return this.#droppedCount;
  }

  reset(): void {
    this.#keyHits.clear();
    this.#globalHits.length = 0;
  }
}
