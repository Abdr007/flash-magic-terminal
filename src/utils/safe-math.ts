/**
 * Numeric safety helpers. All public surfaces should use safeNumber()
 * before performing arithmetic on user / SDK / RPC-derived values.
 */

import { Decimal } from 'decimal.js';

Decimal.set({ precision: 40, rounding: 6 /* ROUND_HALF_EVEN */ });

export function safeNumber(value: unknown, fallback = 0): number {
  if (typeof value !== 'number') return fallback;
  if (!Number.isFinite(value)) return fallback;
  return value;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clamp(t, 0, 1);
}

/** High-precision multiply (avoids float drift on USD * leverage etc). */
export function mul(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return new Decimal(a).times(b).toNumber();
}

/** High-precision add. */
export function add(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return new Decimal(a).plus(b).toNumber();
}

/** High-precision divide; returns 0 on divide-by-zero. */
export function div(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return 0;
  return new Decimal(a).div(b).toNumber();
}

/** Round to N decimal places, half-even. */
export function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  return new Decimal(value).toDecimalPlaces(decimals, 6 /* ROUND_HALF_EVEN */).toNumber();
}
