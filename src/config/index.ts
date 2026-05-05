/**
 * Config loader.
 *
 * Precedence: CLI flag (handled in cli/terminal.ts) > env > defaults.
 * Always loads `.env` on startup if present (no override of process.env).
 */

import { config as loadDotenv } from 'dotenv';
import { homedir } from 'os';
import { resolve, isAbsolute } from 'path';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import type { MagicConfig } from '../types/index.js';
import { safeEnvBool, safeEnvNumber, safeEnvString } from '../utils/safe-env.js';

// ─── Config file (~/.magic/config.json) ──────────────────────────────────────
// Precedence: env vars > config.json > defaults.

interface ConfigFileData {
  l1_rpc_url?: string;
  backup_l1_rpc_urls?: string[];
  er_rpc_url?: string;
  network?: string;
  pool_name?: string;
  program_id?: string;
  compute_unit_price?: number;
  max_collateral_per_trade?: number;
  max_position_size?: number;
  max_leverage?: number;
  max_trades_per_minute?: number;
  min_delay_between_trades_ms?: number;
  auto_confirm?: boolean;
  fast_confirm?: boolean;
}

const CONFIG_PATH = resolve(homedir(), '.magic', 'config.json');

function loadConfigFile(): ConfigFileData {
  try {
    if (!existsSync(CONFIG_PATH)) return {};
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return parsed as ConfigFileData;
  } catch {
    return {};
  }
}

/** Persist a single field to ~/.magic/config.json (merge with existing). */
export function saveConfigField(key: keyof ConfigFileData | string, value: unknown): void {
  let data: Record<string, unknown> = {};
  try {
    if (existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    }
  } catch {
    /* fresh file */
  }
  if (value === undefined) delete data[key];
  else data[key] = value;
  mkdirSync(resolve(homedir(), '.magic'), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

/** Read backup RPC list from config.json. */
export function loadBackupL1Rpcs(): string[] {
  const file = loadConfigFile();
  return Array.isArray(file.backup_l1_rpc_urls) ? file.backup_l1_rpc_urls : [];
}

// On-chain constants (verified from SDK PoolConfig.json + on-chain reads).
export const MAGIC_TRADE_PROGRAM_ID_MAINNET = 'FTv2RxXarPfNta45HTTMVaGvjzsGg27FXJ3hEKWBhrzV';
export const MAGIC_TRADE_PROGRAM_ID_DEVNET = 'FMTgsEDaPPfJi1PKD67McLTC5n833T4irbBP53LLxtvj';
export const MAGIC_ROUTER_URL_MAINNET = 'https://flashtrade.magicblock.app/';
export const MAGIC_ROUTER_URL_DEVNET = 'https://devnet-router.magicblock.app/';
export const MAGIC_POOL_NAME_MAINNET = 'Pool.0';
export const MAGIC_POOL_NAME_DEVNET = 'Pool.1';
export const DEFAULT_L1_RPC_MAINNET = 'https://api.mainnet-beta.solana.com';
export const DEFAULT_L1_RPC_DEVNET = 'https://api.devnet.solana.com';

let _dotenvLoaded = false;
function loadEnvOnce(): void {
  if (_dotenvLoaded) return;
  loadDotenv();
  _dotenvLoaded = true;
}

function resolveHome(p: string): string {
  if (p.startsWith('~/') || p === '~') {
    return resolve(homedir(), p.slice(p.startsWith('~/') ? 2 : 1));
  }
  return isAbsolute(p) ? p : resolve(p);
}

/**
 * Validate an RPC URL: must be HTTPS (or HTTP for localhost/devnet workflows),
 * no embedded credentials, parseable.
 */
export function validateRpcUrl(url: string, label = 'RPC_URL'): string {
  if (!url) throw new Error(`${label} is empty`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} is not a valid URL: ${url}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname.endsWith('.local');
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error(`${label} must use HTTPS (got ${parsed.protocol})`);
  }
  return parsed.toString();
}

export function loadConfig(): MagicConfig {
  loadEnvOnce();
  const file = loadConfigFile();

  const network = (safeEnvString('MAGIC_NETWORK', file.network ?? 'mainnet-beta').toLowerCase() === 'devnet'
    ? 'devnet'
    : 'mainnet-beta') as MagicConfig['network'];

  const isMainnet = network === 'mainnet-beta';
  const poolName = safeEnvString('MAGIC_POOL_NAME', file.pool_name ?? (isMainnet ? MAGIC_POOL_NAME_MAINNET : MAGIC_POOL_NAME_DEVNET));

  const erRpcUrl = validateRpcUrl(
    safeEnvString('MAGIC_RPC_URL', file.er_rpc_url ?? (isMainnet ? MAGIC_ROUTER_URL_MAINNET : MAGIC_ROUTER_URL_DEVNET)),
    'MAGIC_RPC_URL',
  );

  const l1RpcUrl = validateRpcUrl(
    safeEnvString('MAGIC_L1_RPC_URL', file.l1_rpc_url ?? (isMainnet ? DEFAULT_L1_RPC_MAINNET : DEFAULT_L1_RPC_DEVNET)),
    'MAGIC_L1_RPC_URL',
  );

  const programIdOverride = safeEnvString('MAGIC_PROGRAM_ID', file.program_id ?? '') || undefined;
  const walletPath = resolveHome(safeEnvString('MAGIC_WALLET_PATH', '~/.config/solana/id.json'));

  return {
    network,
    poolName,
    erRpcUrl,
    l1RpcUrl,
    programIdOverride,
    walletPath,
    computeUnitPrice: safeEnvNumber('COMPUTE_UNIT_PRICE', file.compute_unit_price ?? 50_000),
    autoConfirm: safeEnvBool('MAGIC_AUTO_CONFIRM', file.auto_confirm ?? true),
    fastConfirm: safeEnvBool('MAGIC_FAST_CONFIRM', file.fast_confirm ?? true),
    maxCollateralPerTrade: safeEnvNumber('MAX_COLLATERAL_PER_TRADE', file.max_collateral_per_trade ?? 0),
    maxPositionSize: safeEnvNumber('MAX_POSITION_SIZE', file.max_position_size ?? 0),
    maxLeverage: safeEnvNumber('MAX_LEVERAGE', file.max_leverage ?? 0),
    maxTradesPerMinute: safeEnvNumber('MAX_TRADES_PER_MINUTE', file.max_trades_per_minute ?? 10),
    minDelayBetweenTradesMs: safeEnvNumber('MIN_DELAY_BETWEEN_TRADES_MS', file.min_delay_between_trades_ms ?? 1000),
  };
}
