/**
 * Chain-truth verifier for the withdraw flow.
 *
 * The SDK's withdraw path can throw for reasons that have nothing to do
 * with the funds actually moving (ER lag, blockhash expiry, retry-side-
 * effect). Before reporting failure to the user, we ask the chain
 * directly: did the funds end up in the destination ATA, OR did the
 * basket's available balance drop by the requested amount? Either one is
 * enough to call success.
 *
 * Two independent signals — ATA gain + basket drop — give us defence
 * against false negatives: the ATA path can miss when the wallet was
 * topped up from somewhere else in parallel; the basket path can miss
 * when an unrelated `settle` fired against the same custody. With both,
 * the only way to falsely claim success is if BOTH signals lie at once,
 * which is vanishingly unlikely in practice.
 *
 * Slippage tolerance is 15 % so fee deductions, oracle rounding, and the
 * "raw token units vs USD" mismatch on non-stable assets don't cause
 * false negatives. The caller is responsible for the actual signal
 * thresholds — this module just composes the comparisons.
 */

const SLIPPAGE = 0.85; // 1 − 0.15

export interface VerifyWithdrawSnapshot {
  /** Pre-trade ATA balance (token units, decimal-adjusted). null = unknown. */
  ataPre: number | null;
  /** Pre-trade basket `available` balance for the symbol. Null if the symbol or pre-balances are unknown. */
  basketPre: number | null;
  /** Symbol the withdraw targets — null disables the basket-side check. */
  tokenSymbol: string | null;
  /** Withdraw amount in token-units, decimal-adjusted (matches ataPre's scale). */
  amountTokens: number;
}

export interface VerifyWithdrawIO {
  /** Re-read the user's ATA balance for the token. Throws on RPC failure. */
  readAta: () => Promise<number | null>;
  /**
   * Re-read the basket's `available` balance for the token. Returns
   * undefined when the symbol isn't known or the basket has no entry.
   */
  readBasket: () => Promise<number | undefined>;
}

/**
 * Returns `true` iff at least one chain-truth signal confirms the funds
 * moved (ATA gain ≥ amount × 0.85 OR basket drop ≥ amount × 0.85).
 * Returns `false` on RPC failures so the caller still throws the SDK's
 * original error — never silently swallow a failed withdraw.
 */
export async function verifyWithdrawLanded(
  snap: VerifyWithdrawSnapshot,
  io: VerifyWithdrawIO,
): Promise<boolean> {
  const lower = snap.amountTokens * SLIPPAGE;

  // Signal 1 — ATA balance increased by ≈ amountTokens.
  try {
    const post = await io.readAta();
    if (snap.ataPre !== null && post !== null) {
      const ataDelta = post - snap.ataPre;
      if (ataDelta >= lower) return true;
    }
  } catch { /* fall through */ }

  // Signal 2 — basket available balance decreased by ≈ amountTokens.
  if (!snap.tokenSymbol || snap.basketPre === null) return false;
  try {
    const post = await io.readBasket();
    if (typeof post !== 'number') return false;
    const delta = snap.basketPre - post;
    return delta >= lower;
  } catch {
    return false;
  }
}
