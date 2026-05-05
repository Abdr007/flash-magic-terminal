/**
 * SDK error mapper.
 *
 * Translates raw on-chain / SDK errors into actionable user-facing strings,
 * grounded in the Magic Trade IDL's `errors` array (codes 6000-6111) plus
 * Anchor's framework codes (3000-series). Includes setup hints when the
 * account chain isn't initialized.
 */

import idl from '@flash_trade/magic-trade-client/dist/idl/magic_trade.json' with { type: 'json' };

interface IdlError {
  code: number;
  name: string;
  msg?: string;
}

const ERR_BY_CODE = new Map<number, IdlError>();
for (const e of (idl as { errors?: IdlError[] }).errors ?? []) {
  ERR_BY_CODE.set(e.code, e);
}

// Anchor framework errors we care about.
const ANCHOR_ERRORS: Record<number, { name: string; hint?: string }> = {
  3012: {
    name: 'AccountNotInitialized',
    hint:
      'On-chain account not initialized. Run `setup` to create your basket + user-deposit-ledger, ' +
      'then `deposit USDC <amount>` to fund the vault before trading.',
  },
  3007: {
    name: 'AccountOwnedByWrongProgram',
    hint:
      'A custody/basket account is currently delegated to MagicBlock ER (owned by ' +
      'DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh) and cannot be settled on L1 right now. ' +
      'This typically resolves on its own within a few minutes — try again. If it persists ' +
      'across multiple sessions, the pool needs the protocol authority to commit and undelegate ' +
      'the custody on L1 (a user-side action cannot resolve this).',
  },
  6000: { name: 'CustomError' },
};

interface ParsedCustom {
  code: number;
  name?: string;
  msg?: string;
  hint?: string;
}

/** Extract a numeric `Custom: N` from an SDK / RPC error. */
function extractCustom(err: unknown): ParsedCustom | null {
  if (!err) return null;
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : String((err as { message?: unknown }).message ?? '');
  const logs = (err as { logs?: string[]; transactionLogs?: string[] }).logs ?? (err as { transactionLogs?: string[] }).transactionLogs;

  // Pattern 1: `{ InstructionError: [N, { Custom: M }] }` in the message.
  const customMatch = message.match(/Custom['"]?\s*:\s*(\d+)/);
  if (customMatch) {
    const code = parseInt(customMatch[1], 10);
    return resolveCustom(code, logs);
  }

  // Pattern 2: `0xNNN` hex code in message (Anchor formatting).
  const hexMatch = message.match(/custom program error:\s*0x([0-9a-fA-F]+)/);
  if (hexMatch) {
    const code = parseInt(hexMatch[1], 16);
    return resolveCustom(code, logs);
  }

  // Pattern 3: parse the program logs themselves (`Error Number: NNNN`).
  if (logs && logs.length > 0) {
    for (const line of logs) {
      const m = line.match(/Error Number:\s*(\d+)/);
      if (m) {
        const code = parseInt(m[1], 10);
        return resolveCustom(code, logs);
      }
    }
  }

  return null;
}

function resolveCustom(code: number, logs?: string[]): ParsedCustom {
  const idlEntry = ERR_BY_CODE.get(code);
  if (idlEntry) return { code, name: idlEntry.name, msg: idlEntry.msg };
  const anchor = ANCHOR_ERRORS[code];
  if (anchor) return { code, name: anchor.name, hint: anchor.hint };
  // 0xbc4 is decimal 3012 (AccountNotInitialized).
  if (logs && logs.some((l) => /AccountNotInitialized/.test(l))) {
    return { code, name: 'AccountNotInitialized', hint: ANCHOR_ERRORS[3012].hint };
  }
  return { code };
}

/**
 * Map any SDK / on-chain error into a user-friendly single-line string.
 * If we can't recognise the error, fall back to the original message but
 * still surface the parsed program code when available.
 */
export function mapSdkError(err: unknown, context?: string): string {
  const parsed = extractCustom(err);
  const ctx = context ? `[${context}] ` : '';

  if (parsed) {
    if (parsed.name === 'AccountNotInitialized') {
      return `${ctx}${ANCHOR_ERRORS[3012].hint!}`;
    }
    if (parsed.name === 'InsufficientAvailableBalance') {
      return `${ctx}Insufficient available basket balance (deposits minus obligations). ` +
        `Run \`vault\` to see balances; you may need to \`settle\` pending obligations or \`deposit\` more USDC.`;
    }
    if (parsed.name === 'InsufficientCollateral') {
      return `${ctx}Insufficient collateral for this position. Try a smaller size or higher collateral.`;
    }
    if (parsed.name === 'MaxLeverage' || parsed.name === 'MaxInitLeverage') {
      return `${ctx}Leverage exceeds the market cap. Run \`markets\` to see per-market leverage limits.`;
    }
    if (parsed.name === 'MinLeverage') {
      return `${ctx}Leverage is below the market minimum (typically 1.1x).`;
    }
    if (parsed.name === 'MaxPriceSlippage') {
      return `${ctx}Price slippage exceeded; the market moved while submitting. Retry the trade.`;
    }
    if (parsed.name === 'MaxPositionSize' || parsed.name === 'PositionAmountLimit') {
      return `${ctx}Position would exceed the market's max size. Reduce collateral or leverage.`;
    }
    if (parsed.name === 'MaxExposure' || parsed.name === 'CustodyAmountLimit') {
      return `${ctx}Pool exposure cap reached for this market. Try a smaller size or different market.`;
    }
    if (parsed.name === 'StaleOraclePrice' || parsed.name === 'InvalidOraclePrice' || parsed.name === 'InvalidOracleState') {
      return `${ctx}Oracle price is stale or invalid. Retry in a few seconds — typically self-recovers.`;
    }
    if (parsed.name === 'PendingDepositNotClaimed') {
      return `${ctx}Your previous deposit hasn't been claimed yet. Run \`status\` then retry shortly.`;
    }
    if (parsed.name === 'NoDepositsToClaim') {
      return `${ctx}Nothing to claim — basket has no pending deposits.`;
    }
    if (parsed.hint) return `${ctx}${parsed.hint}`;
    if (parsed.msg) return `${ctx}${parsed.msg} (${parsed.name ?? `code ${parsed.code}`})`;
    if (parsed.name) return `${ctx}${parsed.name} (code ${parsed.code})`;
    return `${ctx}program error ${parsed.code}`;
  }

  // No on-chain code found — return the raw message (may already be helpful).
  return `${ctx}${err instanceof Error ? err.message : String(err)}`;
}

/** True if the error is recoverable by re-running setup / deposit. */
export function isAccountNotInitialized(err: unknown): boolean {
  const p = extractCustom(err);
  return p?.name === 'AccountNotInitialized';
}
