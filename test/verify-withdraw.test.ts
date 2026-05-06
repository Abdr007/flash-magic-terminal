/**
 * Unit tests for `client/verify-withdraw.ts:verifyWithdrawLanded`.
 *
 * These cover the dual-signal logic: ATA gain OR basket drop ≥ 85% of
 * the requested amount → success. Anything less → false (caller throws
 * the SDK's original error).
 */

import { describe, it, expect } from 'vitest';
import { verifyWithdrawLanded, type VerifyWithdrawSnapshot } from '../src/client/verify-withdraw.js';

const baseSnap: VerifyWithdrawSnapshot = {
  ataPre: 100,
  basketPre: 50,
  tokenSymbol: 'USDC',
  amountTokens: 10,
};

describe('verifyWithdrawLanded', () => {
  it('returns true when ATA gained ≥ 85% of amount', async () => {
    const ok = await verifyWithdrawLanded(baseSnap, {
      readAta: async () => 110,        // +10
      readBasket: async () => 50,      // unchanged
    });
    expect(ok).toBe(true);
  });

  it('returns true when ATA gained exactly 85% of amount (boundary)', async () => {
    const ok = await verifyWithdrawLanded(baseSnap, {
      readAta: async () => 100 + 8.5,  // +8.5 = 0.85 × 10
      readBasket: async () => 50,
    });
    expect(ok).toBe(true);
  });

  it('returns true when basket dropped ≥ 85% of amount', async () => {
    const ok = await verifyWithdrawLanded(baseSnap, {
      readAta: async () => 100,        // unchanged
      readBasket: async () => 41,      // -9 (basket lost 9 of 10)
    });
    expect(ok).toBe(true);
  });

  it('returns false when neither signal moved enough', async () => {
    const ok = await verifyWithdrawLanded(baseSnap, {
      readAta: async () => 100.5,      // +0.5
      readBasket: async () => 49.5,    // -0.5
    });
    expect(ok).toBe(false);
  });

  it('falls back to basket when ATA read throws', async () => {
    const ok = await verifyWithdrawLanded(baseSnap, {
      readAta: async () => { throw new Error('rpc down'); },
      readBasket: async () => 41,      // -9
    });
    expect(ok).toBe(true);
  });

  it('returns false when ATA read throws AND basket also throws', async () => {
    const ok = await verifyWithdrawLanded(baseSnap, {
      readAta: async () => { throw new Error('rpc down'); },
      readBasket: async () => { throw new Error('rpc down'); },
    });
    expect(ok).toBe(false);
  });

  it('returns false when tokenSymbol is null and ATA didn\'t gain enough', async () => {
    const ok = await verifyWithdrawLanded(
      { ...baseSnap, tokenSymbol: null, basketPre: null },
      {
        readAta: async () => 101, // +1, below threshold
        readBasket: async () => 0,
      },
    );
    expect(ok).toBe(false);
  });

  it('returns false when ATA pre-balance is unknown and basket signal is also weak', async () => {
    const ok = await verifyWithdrawLanded(
      { ...baseSnap, ataPre: null },
      {
        readAta: async () => 110,
        readBasket: async () => 49.5, // weak
      },
    );
    expect(ok).toBe(false);
  });

  it('handles ATA returning null (no ATA exists yet)', async () => {
    const ok = await verifyWithdrawLanded(baseSnap, {
      readAta: async () => null,
      readBasket: async () => 41,
    });
    expect(ok).toBe(true); // basket signal saves it
  });
});
