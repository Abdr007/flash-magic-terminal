/**
 * Magic-mode local trade history — append-only JSONL at
 * `~/.magic/magic-history.jsonl`.
 *
 * Every magic trade (open / close / partial / increase / TP / SL / limit / etc.)
 * appends one line so the user can see what happened locally even when the
 * audit log got rotated. Independent of `~/.magic/signing-audit.log`, which
 * is the security audit; this is the user-facing journal.
 *
 * Rotation: at 10 MB, the file is renamed to `.old` (single ring) so the
 * journal can never grow without bound and `readFileSync` can never spike RSS.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';

const LOG_PATH = join(homedir(), '.magic', 'magic-history.jsonl');
// Best-effort migration: an earlier version wrote to `~/.flash/magic-history.jsonl`.
// If the new path doesn't exist but the legacy one does, move it in-place so users
// don't lose their journal across the path consolidation.
const LEGACY_PATH = join(homedir(), '.flash', 'magic-history.jsonl');
const MAX_HISTORY_BYTES = 10 * 1024 * 1024;

export interface MagicTradeEntry {
  ts: string; // ISO timestamp
  type:
    | 'open'
    | 'close'
    | 'partial_close'
    | 'increase'
    | 'reverse'
    | 'add_collateral'
    | 'remove_collateral'
    | 'tp'
    | 'sl'
    | 'limit_place'
    | 'limit_cancel'
    | 'trigger_cancel'
    | 'liquidate'
    | 'deposit'
    | 'withdraw'
    | 'settle';
  market?: string;
  side?: 'long' | 'short';
  collateralUsd?: number;
  sizeUsd?: number;
  leverage?: number;
  triggerPriceUsd?: number;
  txSignature: string;
  network: 'mainnet-beta' | 'devnet';
  walletAddress: string;
}

function ensure(): void {
  const dir = dirname(LOG_PATH);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // One-shot migration from the legacy ~/.flash/magic-history.jsonl path.
  if (!existsSync(LOG_PATH) && existsSync(LEGACY_PATH)) {
    try { renameSync(LEGACY_PATH, LOG_PATH); } catch { /* best-effort */ }
  }
}

function rotateIfLarge(): void {
  try {
    if (!existsSync(LOG_PATH)) return;
    const size = statSync(LOG_PATH).size;
    if (size <= MAX_HISTORY_BYTES) return;
    const oldPath = LOG_PATH + '.old';
    try { renameSync(LOG_PATH, oldPath); } catch { /* fallthrough */ }
    writeFileSync(LOG_PATH, '', { mode: 0o600 });
  } catch {
    // best-effort — never block trading on a rotation hiccup
  }
}

export function recordMagicTrade(entry: MagicTradeEntry): void {
  try {
    ensure();
    rotateIfLarge();
    appendFileSync(LOG_PATH, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch {
    // best-effort — don't crash on log failure
  }
}

/** Read most recent N entries, newest last. */
export function readMagicHistory(limit = 20, walletFilter?: string): MagicTradeEntry[] {
  if (!existsSync(LOG_PATH)) return [];
  try {
    const lines = readFileSync(LOG_PATH, 'utf8').trim().split('\n').filter(Boolean);
    const entries: MagicTradeEntry[] = [];
    for (const ln of lines) {
      try {
        const e = JSON.parse(ln) as MagicTradeEntry;
        if (walletFilter && e.walletAddress !== walletFilter) continue;
        entries.push(e);
      } catch {
        /* skip corrupt line */
      }
    }
    return entries.slice(-limit);
  } catch {
    return [];
  }
}
