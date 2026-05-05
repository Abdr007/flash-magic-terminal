/**
 * High-resolution latency helpers using `process.hrtime.bigint()`.
 *
 * All durations are returned in milliseconds (fractional). The hot path
 * uses these to budget against the sub-100ms warm target.
 */

const NS_PER_MS = 1_000_000n;

export function now(): bigint {
  return process.hrtime.bigint();
}

export function elapsedMs(start: bigint): number {
  const delta = process.hrtime.bigint() - start;
  // Convert to ms with µs precision
  const whole = Number(delta / NS_PER_MS);
  const frac = Number(delta % NS_PER_MS) / 1_000_000;
  return whole + frac;
}

/** Run an async fn and return its result + elapsed ms. */
export async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = now();
  const value = await fn();
  return { value, ms: elapsedMs(start) };
}

/**
 * Rolling latency buckets — keeps the last N samples and exposes
 * p50 / p95 / p99 for live status displays.
 */
export class LatencyTracker {
  private samples: number[] = [];
  private readonly cap: number;

  constructor(cap = 256) {
    this.cap = Math.max(8, cap);
  }

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.samples.push(ms);
    if (this.samples.length > this.cap) {
      this.samples.splice(0, this.samples.length - this.cap);
    }
  }

  get count(): number {
    return this.samples.length;
  }

  percentile(p: number): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
    return sorted[idx];
  }

  reset(): void {
    this.samples.length = 0;
  }

  snapshot(): { count: number; p50: number; p95: number; p99: number; last: number } {
    return {
      count: this.samples.length,
      p50: this.percentile(50),
      p95: this.percentile(95),
      p99: this.percentile(99),
      last: this.samples[this.samples.length - 1] ?? 0,
    };
  }
}
