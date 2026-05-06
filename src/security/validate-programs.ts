/**
 * Program-ID whitelist for the Magic Trade hot path.
 *
 * Every instruction sent to L1 (mainchain) or ER must target a program in this
 * set. Anything else is treated as supply-chain compromise (e.g. a tampered
 * SDK build pushing a rogue ix into a basket op) and rejected before signing.
 */

import type { TransactionInstruction } from '@solana/web3.js';

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const SYSVAR_RENT = 'SysvarRent111111111111111111111111111111111';
const SYSVAR_CLOCK = 'SysvarC1ock11111111111111111111111111111111';
const SYSVAR_INSTRUCTIONS = 'Sysvar1nstructions1111111111111111111111111';
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const ED25519_PROGRAM = 'Ed25519SigVerify111111111111111111111111111';

// Flash Magic Trade — same on-chain program as L1 Flash Trade on mainnet.
const FMT_MAINNET_PROGRAM = 'FTv2RxXarPfNta45HTTMVaGvjzsGg27FXJ3hEKWBhrzV';
const FMT_DEVNET_PROGRAM = 'FMTgsEDaPPfJi1PKD67McLTC5n833T4irbBP53LLxtvj';

// MagicBlock ER delegation + session keys.
const MAGICBLOCK_DELEGATION_PROGRAM = 'DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh';
const SESSION_KEYS_PROGRAM = 'KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5';

// Event-authority CPI target (Flash). Used for on-chain logs.
const EVENT_AUTHORITY = 'Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp18C';

const BASE_ALLOWED = Object.freeze(
  new Set<string>([
    SYSTEM_PROGRAM,
    TOKEN_PROGRAM,
    TOKEN_2022_PROGRAM,
    ATA_PROGRAM,
    COMPUTE_BUDGET_PROGRAM,
    SYSVAR_RENT,
    SYSVAR_CLOCK,
    SYSVAR_INSTRUCTIONS,
    MEMO_PROGRAM,
    ED25519_PROGRAM,
    EVENT_AUTHORITY,
    FMT_MAINNET_PROGRAM,
    FMT_DEVNET_PROGRAM,
    MAGICBLOCK_DELEGATION_PROGRAM,
    SESSION_KEYS_PROGRAM,
  ]),
);

let ALLOWED: ReadonlySet<string> = BASE_ALLOWED;
// Bump on every allowlist change so callers caching "trusted ix" decisions
// can detect that their cached verdict is stale and re-validate.
let ALLOWED_VERSION = 1;

/** Re-seed the whitelist with extra programs (e.g. pool-specific IDs from PoolConfig). */
export function extendAllowedPrograms(extra: Iterable<string>): void {
  const next = new Set<string>(BASE_ALLOWED);
  for (const id of extra) next.add(id);
  ALLOWED = Object.freeze(next);
  ALLOWED_VERSION += 1;
}

export function getAllowedPrograms(): ReadonlySet<string> {
  return ALLOWED;
}

/** Monotonically-increasing version that bumps every time the allowlist changes. */
export function getAllowlistVersion(): number {
  return ALLOWED_VERSION;
}

/** Throws if any instruction targets an unapproved program. */
export function validateInstructionPrograms(instructions: TransactionInstruction[], context: string): void {
  for (let i = 0; i < instructions.length; i++) {
    const id = instructions[i].programId.toBase58();
    if (!ALLOWED.has(id)) {
      throw new Error(
        `Transaction rejected: instruction ${i} targets unknown program ${id} (${context}). ` +
          `Only approved Solana system programs and Flash Magic Trade programs are allowed.`,
      );
    }
  }
}
