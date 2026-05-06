/**
 * Magic-mode CLI tools — bound to the new SDK-backed MagicTradeClient.
 *
 * Network-aware: defaults follow `config.magicNetwork` (mainnet-beta or devnet).
 * Mainnet uses Pool.0 on Flash's L1 program (FTv2…hrzV) delegated to the ER;
 * devnet uses Pool.1 on FMT (FMTgs…txvj).
 *
 * Categories:
 *   - inspection: `magic inspect`, `magic markets`, `magic portfolio`, `magic delegation`
 *   - lifecycle:  `magic status`, `setup`, `magic deposit`, `faucet`
 *   - trading:    `magic open`, `magic close`, `magic add-collateral`, `magic remove-collateral`
 *   - sessions:   `magic session start|stop|status` (P3 — wired in next pass)
 */

import { z } from 'zod';
import chalk from 'chalk';
import { Connection, PublicKey } from '@solana/web3.js';
import { BN } from '@coral-xyz/anchor';
import { ToolDefinition, ToolContext, ToolResult, TradeSide } from '../types/index.js';
import { MagicTradeClient } from '../client/magic-client.js';
import { formatPrice, formatUsd, formatUsdExact } from '../utils/format.js';
import { getErrorMessage } from '../utils/retry.js';
import { readMagicHistory, recordMagicTrade } from '../security/magic-history.js';
import { startErHealthMonitor, getErHealthMonitor } from '../monitor/magic-er-health.js';
import { startMagicAlerts, stopMagicAlerts, getMagicAlerts } from '../monitor/magic-alerts.js';
import { renderCard, marketHeader, c, DIAMOND, DOT, pad } from '../cli/magic-theme.js';
// Single source of truth for the oracle-price decoder. Property-tested.
import { priceToNumber as priceToNumberLocal } from '../client/math.js';

/** USDC mints — mainnet vs devnet test stable. */
const USDC_MINT_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_MINT_DEVNET = 'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr';

/**
 * Pick the explorer base host. Default: Solana Explorer.
 * Override via FLASH_EXPLORER=solscan (or =explorer to be explicit).
 *
 * For magic-mode mainnet trades, all writes hit the ER, so the tx is only
 * visible to clients pointed at the ER's RPC. Both Solscan and Solana Explorer
 * accept `?cluster=custom&customUrl=<er>`. URL-encoded so the link copies
 * cleanly into a browser bar without breaking on `://`.
 */
function explorerBase(): { tx: string; acct: string } {
  const which = (process.env.FLASH_EXPLORER ?? 'explorer').toLowerCase();
  if (which === 'solscan') return { tx: 'https://solscan.io/tx', acct: 'https://solscan.io/account' };
  return { tx: 'https://explorer.solana.com/tx', acct: 'https://explorer.solana.com/address' };
}

/** ER router URL — magic-mode trades land here on mainnet. */
const MAGIC_ER_URL = 'https://flashtrade.magicblock.app/';

/** Build a tx explorer URL. For magic mainnet, includes the ER customUrl. */
/**
 * Sentinels the recovery paths return when an on-chain tx landed but the
 * SDK's polling didn't observe confirmation. They're NOT real signatures —
 * shape-checked here so a stray downstream consumer (history, dashboard,
 * card) can't accidentally render them as `/tx/expired-but-landed` 404s.
 */
const SIG_SENTINELS = new Set(['already-landed', 'expired-but-landed']);

/** True iff `sig` looks like a real ed25519 signature (43-88 base58 chars). */
function isRealSignature(sig: string | undefined | null): sig is string {
  if (!sig) return false;
  if (SIG_SENTINELS.has(sig)) return false;
  return /^[1-9A-HJ-NP-Za-km-z]{43,88}$/.test(sig);
}

function solscanTx(sig: string, network: 'mainnet-beta' | 'devnet'): string {
  // Defensive: never produce a URL for a sentinel or malformed signature.
  // The caller is responsible for rendering an alternate string in that
  // case; we return a stable "(no link)" placeholder so an accidental
  // print doesn't ship a broken hyperlink.
  if (!isRealSignature(sig)) return '(no link — recovered via chain-truth check)';
  const { tx } = explorerBase();
  if (network === 'devnet') return `${tx}/${sig}?cluster=devnet`;
  // Magic mainnet — point at the ER router so the tx resolves.
  return `${tx}/${sig}?cluster=custom&customUrl=${encodeURIComponent(MAGIC_ER_URL)}`;
}

/** Build an account explorer URL. */
function solscanAcct(addr: string, network: 'mainnet-beta' | 'devnet'): string {
  const { acct } = explorerBase();
  if (network === 'devnet') return `${acct}/${addr}?cluster=devnet`;
  // For accounts on magic-mode mainnet, the on-chain account is also on L1
  // (UDL is L1-only, basket is delegated). Keep the link to L1 mainnet so
  // the user always sees the canonical state.
  return `${acct}/${addr}`;
}

/** Flash UI URL — opens in the user's connected-wallet view. */
function flashUiUrl(): string {
  return 'https://beta.flash.trade/';
}

/** Resolve the stable mint for the active network. */
function stableMintFor(network: 'mainnet-beta' | 'devnet'): string {
  return network === 'mainnet-beta' ? USDC_MINT_MAINNET : USDC_MINT_DEVNET;
}

/** Surface program logs from anchor errors — they carry the real reason. */
function formatAnchorError(err: unknown): string {
  const e = err as { message?: string; logs?: string[]; transactionLogs?: string[] };
  const base = e.message ?? String(err);
  const logs = e.logs ?? e.transactionLogs;
  if (logs && logs.length > 0) {
    const trimmed = logs.slice(0, 8).join(' | ');
    return `${base} [logs: ${trimmed}${logs.length > 8 ? '...' : ''}]`;
  }
  return base;
}

/**
 * Cached MagicTradeClient per (network, pool, wallet, erEndpoint) tuple.
 *
 * Why cache: every magic command was rebuilding the client from scratch,
 * losing the warmed blockhash, oracle cache, quote cache, and validated
 * program-set hash. Caching keeps these warm across commands → second
 * trade in same session is significantly faster.
 *
 * When wallet/network/pool/endpoint changes, the old client is shut down
 * (timers cleared) and replaced — no leaks.
 */
const _magicClientCache = new Map<string, MagicTradeClient>();

export function buildMagicClient(context: ToolContext): MagicTradeClient {
  const kp = context.walletManager.getKeypair();
  if (!kp) {
    throw new Error(
      'No wallet loaded. Run `wallet list` to see saved wallets, then `wallet use <name>` ' +
        'to reconnect (or `wallet connect <path>` for a one-shot keypair file).',
    );
  }
  const network = context.config.network ?? 'mainnet-beta';
  const poolName = context.config.poolName ?? (network === 'mainnet-beta' ? 'Pool.0' : 'Pool.1');
  const erEndpoint = context.config.erRpcUrl ?? 'https://flashtrade.magicblock.app/';
  const cacheKey = `${network}:${poolName}:${kp.publicKey.toBase58()}:${erEndpoint}`;

  const cached = _magicClientCache.get(cacheKey);
  if (cached) return cached;

  // Tear down stale clients (different wallet/network/pool/endpoint) so their
  // background timers don't leak.
  for (const [k, c] of _magicClientCache) {
    if (k === cacheKey) continue;
    try {
      c.shutdown();
    } catch {
      /* best-effort */
    }
    _magicClientCache.delete(k);
  }

  const l1Url =
    context.config.l1RpcUrl ??
    (network === 'mainnet-beta' ? 'https://api.mainnet-beta.solana.com' : 'https://api.devnet.solana.com');
  const l1Connection = new Connection(l1Url, 'confirmed');
  const client = new MagicTradeClient({
    wallet: kp,
    l1Connection,
    network,
    poolName,
    erEndpoint,
    programIdOverride: context.config.programIdOverride,
    prioritizationFee: context.config.computeUnitPrice,
    fastConfirm: context.config.fastConfirm,
  });
  _magicClientCache.set(cacheKey, client);
  // Re-attach the reconciler whenever a fresh client is built. setClient is
  // idempotent for the same instance, so this is safe to call on every
  // dispatch — but it covers the wallet-switch path (where the prior client
  // was torn down and the reconciler reference nulled out) without needing
  // a separate hook.
  void import('../core/state-reconciliation.js')
    .then((m) => m.getReconciler().setClient(client))
    .catch(() => { /* best-effort */ });
  return client;
}

/**
 * Pre-build and cache a MagicTradeClient at terminal startup so the first
 * trade doesn't pay the cold-start cost (TLS handshakes, Anchor init, oracle
 * fetch). Idempotent — safe to call multiple times. Returns the cached client.
 */
export function prewarmMagicClient(opts: {
  walletKeypair: import('@solana/web3.js').Keypair;
  network: 'mainnet-beta' | 'devnet';
  poolName: string;
  erEndpoint: string;
  l1Url: string;
  programIdOverride?: string;
  prioritizationFee?: number;
  fastConfirm?: boolean;
}): MagicTradeClient {
  const cacheKey = `${opts.network}:${opts.poolName}:${opts.walletKeypair.publicKey.toBase58()}:${opts.erEndpoint}`;
  const existing = _magicClientCache.get(cacheKey);
  if (existing) return existing;
  const client = new MagicTradeClient({
    wallet: opts.walletKeypair,
    l1Connection: new Connection(opts.l1Url, 'confirmed'),
    network: opts.network,
    poolName: opts.poolName,
    erEndpoint: opts.erEndpoint,
    programIdOverride: opts.programIdOverride,
    prioritizationFee: opts.prioritizationFee,
    fastConfirm: opts.fastConfirm ?? true,
  });
  _magicClientCache.set(cacheKey, client);
  // Pre-warm the most-traded symbols (SOL + BTC) and start the background
  // refresher so subsequent opens skip the ~300-500ms quote simulate.
  // fetchOraclePrice now populates oracleCache directly, so the very first
  // trade after launch can synthesize size locally.
  for (const sym of ['SOL', 'BTC', 'ETH']) {
    client.watchOraclePrice(sym);
    client.fetchOraclePrice(sym).catch(() => undefined);
  }
  return client;
}

/** Tear down all cached clients — used by tests + shutdown path. */
export function shutdownMagicClients(): void {
  for (const c of _magicClientCache.values()) {
    try {
      c.shutdown();
    } catch {
      /* best-effort */
    }
  }
  _magicClientCache.clear();
}

export const magicInspect: ToolDefinition = {
  name: 'magicInspect',
  description: 'Show the active Magic Trade pool — markets, custodies, delegation, network.',
  parameters: z.object({}),
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);

    const [platform, delegation, basket, udl] = await Promise.all([
      client.fetchPlatform(),
      client.getDelegationStatus(),
      client.fetchBasket(),
      client.fetchUserDepositLedger(),
    ]);
    const pools = client.listPools();
    const markets = client.listMarkets();
    const custodies = client.listCustodies();
    const allConfigs = client.listPoolConfigsAvailable();

    const lines: string[] = [];
    lines.push(`Network:  ${client.network}`);
    lines.push(`Pool:     ${client.poolConfig.poolName} @ ${client.poolConfig.poolAddress.toBase58()}`);
    lines.push(`Program:  ${client.programId.toBase58()}`);
    lines.push(`Wallet:   ${client.walletAddress}`);
    lines.push('');
    lines.push(`Platform: ${platform ? 'initialised' : 'NOT INITIALISED — pool may not be live on this RPC'}`);
    lines.push(`Basket:   ${client.basketPda.toBase58()} (delegated=${delegation.basketDelegated})`);
    lines.push(`UDL:      ${udl ? 'initialised' : 'NOT initialised — run `setup`'}`);
    lines.push('');
    lines.push(`Pools enumerated:    ${pools.length} (active pool only — full list via SDK PoolConfig)`);
    lines.push(`Markets:    ${markets.length}`);
    markets.slice(0, 12).forEach((m) =>
      lines.push(`  ${m.symbol.padEnd(10)} ${m.side.padEnd(5)}  maxLev=${m.maxLev}  ${m.pubkey.slice(0, 8)}…`),
    );
    if (markets.length > 12) lines.push(`  ... +${markets.length - 12} more`);
    lines.push('');
    lines.push(`Custodies:  ${custodies.length}`);
    custodies.slice(0, 12).forEach((c) =>
      lines.push(`  ${c.symbol.padEnd(10)} stable=${c.isStable} decimals=${c.decimals} ${c.pubkey.slice(0, 8)}…`),
    );
    if (custodies.length > 12) lines.push(`  ... +${custodies.length - 12} more`);
    lines.push('');
    lines.push('Other Magic-Block pools (SDK PoolConfig):');
    allConfigs.forEach((p) => lines.push(`  ${p.cluster.padEnd(14)} ${p.poolName}${p.isActive ? ' ← active' : ''}`));

    return {
      success: true,
      message: lines.join('\n'),
      data: {
        network: client.network,
        poolName: client.poolConfig.poolName,
        platformInitialised: platform !== null,
        basketInitialised: basket !== null,
        basketDelegated: delegation.basketDelegated,
        marketCount: markets.length,
        custodyCount: custodies.length,
      },
    };
  },
};

export const magicDelegation: ToolDefinition = {
  name: 'magicDelegation',
  description: 'Show basket delegation status (whether trades route to ER or L1).',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const status = await client.getDelegationStatus();
    return {
      success: true,
      message: `basket=${client.basketPda.toBase58()} delegated=${status.basketDelegated}`,
      data: { basketDelegated: status.basketDelegated },
    };
  },
};

export const magicPortfolio: ToolDefinition = {
  name: 'magicPortfolio',
  description: 'Fetch user portfolio from the ER (real on-chain basket + user_deposit_ledger).',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const portfolio = await client.getPortfolio();
    const walletShort = `${portfolio.walletAddress.slice(0, 4)}…${portfolio.walletAddress.slice(-4)}`;
    const basketShort = `${client.basketPda.toBase58().slice(0, 4)}…${client.basketPda.toBase58().slice(-4)}`;

    const summaryRows = [
      { label: 'Wallet',      value: `${c.primary(walletShort)}  ${c.muted(portfolio.walletAddress)}` },
      { label: 'Basket',      value: `${c.primary(basketShort)}  ${c.muted(solscanAcct(client.basketPda.toBase58(), client.network))}` },
      // Wallet-side liquid balance — distinguish clearly from basket
      // Collateral below. Was 'Balance' which read like a basket field.
      { label: 'In wallet',  value: `${c.primary(`${portfolio.balance.toFixed(2)} ${portfolio.balanceLabel}`)}` },
      { label: 'Collateral',  value: c.primary(formatUsd(portfolio.totalCollateralUsd)) },
      { label: 'Unrealized',  value: portfolio.totalUnrealizedPnl >= 0
        ? c.long(formatUsd(portfolio.totalUnrealizedPnl))
        : c.short(formatUsd(portfolio.totalUnrealizedPnl)) },
      { label: 'Positions',   value: c.primary(String(portfolio.positions.length)) },
    ];

    const tone = portfolio.totalUnrealizedPnl >= 0 ? 'info' : 'warn';
    const subtitle = portfolio.positions.length === 0
      ? c.muted('no open positions')
      : `${DIAMOND}  ${c.muted(`${portfolio.positions.length} open`)}`;

    let message = renderCard({
      status: 'Portfolio',
      tone,
      subtitle,
      columns: 1,
      rows: summaryRows,
    });

    if (portfolio.positions.length > 0) {
      const posLines: string[] = [];
      for (const p of portfolio.positions) {
        const pnlColor = p.unrealizedPnl >= 0 ? c.long : c.short;
        const sideColor = p.side === 'long' ? c.long : c.short;
        posLines.push(
          `  ${c.teal('▌')}  ${c.primary.bold(p.market.padEnd(7))} ${sideColor(p.side.toUpperCase().padEnd(5))} ${c.muted(`${p.leverage.toFixed(1)}x`)}  ` +
          `${c.muted('size')} ${c.primary(formatUsd(p.sizeUsd))}  ` +
          `${c.muted('entry')} ${c.primary(`$${p.entryPrice.toFixed(4)}`)}  ` +
          `${c.muted('mark')} ${c.primary(`$${p.markPrice.toFixed(4)}`)}  ` +
          `${c.muted('pnl')} ${pnlColor(formatUsd(p.unrealizedPnl))}  ` +
          `${c.muted('liq')} ${c.warn(`$${p.liquidationPrice.toFixed(4)}`)}`,
        );
      }
      message += '\n' + posLines.join('\n') + '\n';
      message += `\n  ${c.cyan('→')} ${c.muted(`UI: ${flashUiUrl()} (connect ${walletShort} to see same positions)`)}\n`;
    }

    return {
      success: true,
      message,
      data: { portfolio, basketPda: client.basketPda.toBase58() },
    };
  },
};

/**
 * Read the on-chain basket directly and verify it matches what the UI sees.
 * Useful when the user wants to confirm CLI/UI parity.
 */
export const magicVerify: ToolDefinition = {
  name: 'magicVerify',
  description: 'Verify on-chain state matches what the Flash UI sees (basket, positions).',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const [basket, delegation] = await Promise.all([
      client.fetchBasket(),
      client.getDelegationStatus(),
    ]);
    const positionCount = (basket as { positions?: unknown[] } | null)?.positions?.length ?? 0;
    const orderCount = (basket as { orders?: unknown[] } | null)?.orders?.length ?? 0;

    const lines = [
      `Verification — same accounts the Flash UI reads:`,
      ``,
      `  Network:        ${client.network}`,
      `  Pool:           ${client.poolConfig.poolName} (${client.poolConfig.poolAddress.toBase58()})`,
      `  Program:        ${client.programId.toBase58()}`,
      `  Wallet:         ${client.walletAddress}`,
      ``,
      `  Basket PDA:     ${client.basketPda.toBase58()}`,
      `    on-chain:     ${basket ? '✓ exists' : '✗ NOT FOUND — UI will show no positions'}`,
      `    delegated:    ${delegation.basketDelegated ? '✓ to ER (UI must read flashtrade.magicblock.app)' : '✗ on L1'}`,
      `    positions:    ${positionCount}`,
      `    orders:       ${orderCount}`,
      `    solscan:      ${solscanAcct(client.basketPda.toBase58(), client.network)}`,
      ``,
      `  Open in UI:     ${flashUiUrl()}    (connect wallet ${client.walletAddress.slice(0, 8)}…)`,
      ``,
      `Every CLI trade writes to these accounts. Anything you see here is what the UI sees.`,
    ];
    return {
      success: true,
      message: lines.join('\n'),
      data: {
        basketPda: client.basketPda.toBase58(),
        positionCount,
        orderCount,
        delegated: delegation.basketDelegated,
      },
    };
  },
};

/** Infer category from a custody's pyth ticker (Crypto.SOL/USD, FX.EUR/USD, etc.). */
function categoryOf(pythTicker?: string): 'Crypto' | 'Equity' | 'FX' | 'Metal' | 'Commodity' | 'Other' {
  if (!pythTicker) return 'Other';
  if (pythTicker.startsWith('Crypto.')) return 'Crypto';
  if (pythTicker.startsWith('Equity.')) return 'Equity';
  if (pythTicker.startsWith('FX.')) return 'FX';
  if (pythTicker.startsWith('Metal.')) return 'Metal';
  if (pythTicker.startsWith('Commodities.')) return 'Commodity';
  return 'Other';
}

export const magicMarkets: ToolDefinition = {
  name: 'magicMarkets',
  description: 'List all markets in the active Magic Trade pool grouped by category, with leverage caps.',
  parameters: z.object({ category: z.string().optional(), filter: z.string().optional() }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const filterCat = (params.category as string | undefined)?.toLowerCase();
    const filterSym = (params.filter as string | undefined)?.toUpperCase();
    const pool = client.poolConfig;

    // Build per-symbol summary: side(s) available, maxLev, degenMaxLev, lock, category.
    type Row = {
      symbol: string;
      pair: string;
      category: ReturnType<typeof categoryOf>;
      sides: { side: 'long' | 'short'; lockSymbol: string; maxLev: number; degenMaxLev: number; pubkey: string }[];
    };
    const bySym = new Map<string, Row>();
    for (const m of pool.markets) {
      const target = pool.custodies.find((c) => c.custodyAccount.equals(m.targetCustody));
      const lock = pool.custodies.find((c) => c.custodyAccount.equals(m.collateralCustody));
      if (!target) continue;
      if (filterSym && target.symbol !== filterSym) continue;
      const tok = pool.tokens.find((t) => t.symbol === target.symbol);
      const cat = categoryOf(tok?.pythTicker);
      if (filterCat && cat.toLowerCase() !== filterCat) continue;
      let row = bySym.get(target.symbol);
      if (!row) {
        const pair = (tok?.pythTicker?.split('.').pop() ?? `${target.symbol}/USD`).replace(/\/USD$/, '/USD');
        row = { symbol: target.symbol, pair, category: cat, sides: [] };
        bySym.set(target.symbol, row);
      }
      const sideStr = (typeof m.side === 'string' ? m.side : Object.keys(m.side as object)[0]) as 'long' | 'short';
      row.sides.push({
        side: sideStr,
        lockSymbol: lock?.symbol ?? '?',
        maxLev: m.maxLev,
        degenMaxLev: m.degenMaxLev,
        pubkey: m.marketAccount.toBase58(),
      });
    }

    // Group by category, render as a single tight table.
    const CATS: ReturnType<typeof categoryOf>[] = ['Crypto', 'Equity', 'FX', 'Metal', 'Commodity', 'Other'];
    const out: string[] = [
      '',
      `  ${chalk.cyan.bold(`MARKETS`)}  ${chalk.dim(`${bySym.size} symbols · ${Array.from(bySym.values()).reduce((n, r) => n + r.sides.length, 0)} markets · pool ${pool.poolName}`)}`,
      `  ${chalk.dim('─'.repeat(74))}`,
    ];
    for (const cat of CATS) {
      const rows = Array.from(bySym.values()).filter((r) => r.category === cat);
      if (rows.length === 0) continue;
      // Per-category dynamic widths so any symbol / pair gets at least a
      // 2-space separator after it. Without this, an 8-char symbol like
      // `CRUDEOIL` collides with the next column. Header labels are also
      // included in the width calc so they never wrap below their data.
      const symW = Math.max(6, ...rows.map((r) => r.symbol.length)) + 2;
      const pairW = Math.max(4, ...rows.map((r) => r.pair.length)) + 2;
      const longLockW = Math.max(6, ...rows.map((r) => (r.sides.find((s) => s.side === 'long')?.lockSymbol ?? '-').length)) + 2;
      const shortLockW = Math.max(6, ...rows.map((r) => (r.sides.find((s) => s.side === 'short')?.lockSymbol ?? '-').length)) + 2;
      out.push('');
      out.push(`  ${chalk.cyan(cat.toUpperCase())}  ${chalk.dim(`(${rows.length})`)}`);
      out.push(
        '    ' +
          chalk.dim('Symbol'.padEnd(symW)) +
          chalk.dim('Pair'.padEnd(pairW)) +
          chalk.dim('L lock'.padEnd(longLockW)) +
          chalk.dim('S lock'.padEnd(shortLockW)) +
          chalk.dim('Max Leverage'),
      );
      for (const r of rows.sort((a, b) => a.symbol.localeCompare(b.symbol))) {
        const longSide = r.sides.find((s) => s.side === 'long');
        const shortSide = r.sides.find((s) => s.side === 'short');
        // Cap at 500x — Flash Magic Trade's documented public maximum.
        // The SDK's `degenMaxLev` field exists internally but isn't exposed
        // in the official UI and showing it implied a 1000x cap that doesn't
        // exist for users.
        const rawMaxLev = Math.max(longSide?.maxLev ?? 0, shortSide?.maxLev ?? 0);
        const maxLev = Math.min(500, rawMaxLev);
        out.push(
          '    ' +
            chalk.bold(r.symbol.padEnd(symW)) +
            chalk.dim(r.pair.padEnd(pairW)) +
            (longSide?.lockSymbol ?? '-').padEnd(longLockW) +
            (shortSide?.lockSymbol ?? '-').padEnd(shortLockW) +
            chalk.green(`${maxLev}x`),
        );
      }
    }
    out.push('');
    out.push(chalk.dim('  Filter: `markets crypto`, `markets fx`, `markets sol`'));
    out.push('');
    return {
      success: true,
      message: out.join('\n'),
      data: { count: bySym.size, totalMarkets: Array.from(bySym.values()).reduce((n, r) => n + r.sides.length, 0) },
    };
  },
};

/** Preflight — show everything needed to decide "can I trade right now?" */
export const magicStatus: ToolDefinition = {
  name: 'magicStatus',
  description: 'Show wallet + basket + deposit state. Preflight before trading.',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const stable = stableMintFor(client.network);
    const p = await client.preflight(new PublicKey(stable));
    const minSol = client.network === 'mainnet-beta' ? 0.005 : 0.01;
    const faucetHint = client.network === 'mainnet-beta'
      ? c.muted('← top up SOL on mainnet')
      : c.muted('← run `faucet` for devnet SOL');

    const ok = (v: boolean) => (v ? c.long('✔ ready') : c.short('✖ not ready'));
    const walletShort = `${p.walletAddress.slice(0, 4)}…${p.walletAddress.slice(-4)}`;
    const solWarn = p.l1SolBalance < minSol ? `  ${faucetHint}` : '';
    const udlWarn = !p.udlInitialised ? `  ${c.muted('← run `setup`')}` : '';
    const basketWarn = !p.basketInitialised ? `  ${c.muted('← run `setup`')}` : '';
    const delegateWarn = p.basketInitialised && !p.basketDelegated ? `  ${c.muted('← run `setup` or `delegate`')}` : '';
    const stableAta = p.stableAtaExists
      ? `${c.primary('exists')}  ${c.muted(`raw=${p.stableAtaBalance ?? '?'}`)}`
      : c.muted('not yet — auto-created on deposit');
    const depositLabel = p.depositCount > 0
      ? c.primary(String(p.depositCount))
      : `${c.warn('0')}  ${c.muted('← run `deposit ' + stable + ' <amount>`')}`;

    const allReady = p.udlInitialised && p.basketInitialised && p.basketDelegated && p.depositCount > 0;
    const subtitle = allReady ? c.long('● ready to trade') : c.warn('● setup incomplete');

    const card = renderCard({
      status: 'Status',
      tone: allReady ? 'info' : 'warn',
      subtitle,
      columns: 1,
      rows: [
        { label: 'Network',    value: `${c.primary(p.network)} ${c.muted('·')} ${c.primary(p.poolName)}` },
        { label: 'Wallet',     value: `${c.primary(walletShort)}  ${c.muted(p.walletAddress)}` },
        { label: 'SOL',        value: `${c.primary(p.l1SolBalance.toFixed(4))} SOL${solWarn}` },
        { label: 'UDL',        value: `${ok(p.udlInitialised)}${udlWarn}` },
        { label: 'Basket',     value: `${ok(p.basketInitialised)}${basketWarn}` },
        { label: 'Delegation', value: `${ok(p.basketDelegated)}${delegateWarn}` },
        { label: 'Stable ATA', value: stableAta },
        { label: 'Deposits',   value: depositLabel },
      ],
    });
    return { success: true, message: card, data: { preflight: p } };
  },
};

export const magicFaucet: ToolDefinition = {
  name: 'magicFaucet',
  description: 'Show faucet URLs for devnet SOL and Flash Magic Trade test tokens (devnet only).',
  async execute(_params, context): Promise<ToolResult> {
    const network = context.config.network ?? 'mainnet-beta';
    if (network === 'mainnet-beta') {
      return {
        success: true,
        message:
          'Mainnet has no faucet — fund your wallet with real SOL + USDC.\n' +
          'For testing, switch to devnet by setting `MAGIC_NETWORK=devnet` in your .env.',
      };
    }
    const msg = [
      'Devnet SOL:',
      '  https://faucet.solana.com/     (captcha-gated, 1 SOL per request)',
      '  https://faucet.triangleplatform.com/solana/devnet',
      '  solana airdrop 2 --url devnet   (CLI; often rate-limited)',
      '',
      `Devnet stable mint (Magic Trade collateral): ${USDC_MINT_DEVNET}`,
      '  No public faucet — coordinate via Flash team.',
    ].join('\n');
    return { success: true, message: msg };
  },
};

/** One-time per-wallet setup: init UDL, init basket, delegate basket. Idempotent. */
export const magicSetup: ToolDefinition = {
  name: 'magicSetup',
  description: 'One-time setup: initialize user deposit ledger, basket, and delegate basket to the ER.',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const steps: string[] = [];

    const pre = await client.preflight();
    const minSol = client.network === 'mainnet-beta' ? 0.005 : 0.01;
    if (pre.l1SolBalance < minSol) {
      return {
        success: false,
        message:
          `✗ wallet L1 SOL balance is ${pre.l1SolBalance.toFixed(6)} — need at least ${minSol} to pay for init+delegate.\n` +
          (client.network === 'mainnet-beta'
            ? '  Top up SOL on mainnet from any exchange/wallet.'
            : '  Get devnet SOL: https://faucet.solana.com/  (or run `faucet` for more options)'),
      };
    }
    steps.push(`preflight ok (L1 SOL: ${pre.l1SolBalance.toFixed(4)})`);

    // Composite op — three sequential L1 sends. Wait out the inter-trade
    // rate-limit cooldown between each leg so the second/third don't get
    // refused with "rate limited" mid-setup.
    const { getSigningGuard } = await import('../security/signing-guard.js');
    const guard = getSigningGuard();

    try {
      const udlSig = await client.initializeUserDepositLedger();
      steps.push(udlSig === 'already_initialised' ? '✓ UserDepositLedger: already initialised' : `✓ UserDepositLedger initialised: ${udlSig}`);
    } catch (err) {
      steps.push(`✗ initializeUserDepositLedger: ${formatAnchorError(err)}`);
    }

    await guard.waitForRateLimit();

    try {
      const basketSig = await client.initializeBasket();
      steps.push(basketSig === 'already_initialised' ? '✓ Basket: already initialised' : `✓ Basket initialised: ${basketSig}`);
    } catch (err) {
      steps.push(`✗ initializeBasket: ${formatAnchorError(err)}`);
    }

    await guard.waitForRateLimit();

    try {
      const del = await client.getDelegationStatus();
      if (del.basketDelegated) {
        steps.push('✓ Basket: already delegated to ER');
      } else {
        const sig = await client.delegateBasket();
        steps.push(`✓ Basket delegated to ER: ${sig}`);
      }
    } catch (err) {
      steps.push(`✗ delegateBasket: ${formatAnchorError(err)}`);
    }

    return {
      success: true,
      message: steps.join('\n'),
      data: { steps },
    };
  },
};

/**
 * Deposit tokens into the UserDepositLedger (vault) on L1.
 * Accepts a symbol (USDC, SOL, etc.) OR a raw mint pubkey, and a human amount.
 * Examples:
 *   magic deposit USDC 50          → $50 USDC into vault
 *   magic deposit SOL 0.1          → 0.1 SOL into vault
 */
export const magicDeposit: ToolDefinition = {
  name: 'magicDeposit',
  description: 'Deposit collateral to the vault (UDL on L1). args: symbol-or-mint, amount (human units).',
  parameters: z.object({ token: z.string(), amount: z.number().positive() }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const tokenArg = String(params.token);
    const amountHuman = params.amount as number;

    // Resolve symbol → mint via PoolConfig; fall back to treating tokenArg as a raw mint.
    let mintPk: PublicKey;
    let decimals: number;
    let symbol: string;
    const cust = client.poolConfig.custodies.find((c) => c.symbol === tokenArg.toUpperCase());
    if (cust) {
      mintPk = cust.mintKey;
      decimals = cust.decimals;
      symbol = cust.symbol;
    } else {
      try {
        mintPk = new PublicKey(tokenArg);
      } catch {
        return { success: false, message: `Unknown token '${tokenArg}'. Use a symbol (USDC, SOL, BTC…) or a valid mint pubkey.` };
      }
      const resolved = client.poolConfig.custodies.find((c) => c.mintKey.equals(mintPk));
      if (!resolved) {
        return { success: false, message: `Mint ${mintPk.toBase58()} is not a custody in Pool.0. Run \`inspect\` to see supported tokens.` };
      }
      decimals = resolved.decimals;
      symbol = resolved.symbol;
    }

    const amountRaw = BigInt(Math.floor(amountHuman * 10 ** decimals));
    const sig = await client.depositDirect(mintPk, amountRaw);
    return {
      success: true,
      message: renderCard({
        status: 'Deposit Complete',
        tone: 'open',
        subtitle: `${c.long('⇣')}  ${c.muted('wallet → Flash Account')}`,
        columns: 1,
        rows: [
          { label: 'Token',  value: c.primary.bold(symbol) },
          { label: 'Amount', value: c.primary(`${amountHuman} ${symbol}`) },
          { label: 'Mint',   value: c.muted(mintPk.toBase58()) },
        ],
        url: solscanTx(sig, client.network),
      }),
      txSignature: sig,
    };
  },
};

/**
 * Withdraw tokens from the vault — 2-step process: queue request via the ER,
 * then settle on L1. Bundled into one CLI command.
 */

/** MagicBlock ER delegation program. A custody owned by this program means
 *  it's currently delegated to the rollup and L1 settlement (the second step
 *  of withdraw) cannot run on it — caller will hit Anchor 3007. */
const ER_DELEGATION_PROGRAM_ID = 'DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh';

/**
 * Pre-flight: report which custodies are currently L1-withdrawable and which
 * are delegated to the ER (and thus blocked from withdraw until the protocol
 * authority commits + undelegates).
 *
 * Reads each custody's account owner via getMultipleAccountsInfo and matches
 * against the Flash program ID (good) or DELeGGv... (delegated, blocked).
 * No signatures, no fees — purely a read.
 */
export const magicWithdrawStatus: ToolDefinition = {
  name: 'magicWithdrawStatus',
  description: 'Per-custody withdraw readiness. Reports which custodies are L1-ready vs delegated to ER.',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    // l1Connection + programId live on the WRAPPER (MagicTradeClient), not
    // on the underlying SDK client. They're declared private but exist at
    // runtime — the cast pierces TS's compile-time visibility.
    const wrap = client as unknown as { l1Connection: import('@solana/web3.js').Connection; programId: PublicKey };
    const flashProgramId = wrap.programId.toBase58();

    const custodies = client.poolConfig.custodies;
    const keys = custodies.map((cu) => cu.custodyAccount);
    const infos = await wrap.l1Connection.getMultipleAccountsInfo(keys, 'confirmed');

    let readyCount = 0;
    let delegatedCount = 0;
    let unknownCount = 0;
    const rows: Array<{ label: string; value: string }> = [];

    for (let i = 0; i < custodies.length; i++) {
      const cu = custodies[i];
      const info = infos[i];
      let status: string;
      if (!info) {
        unknownCount++;
        status = c.faint('? unreadable');
      } else if (info.owner.toBase58() === flashProgramId) {
        readyCount++;
        status = c.long('● ready');
      } else if (info.owner.toBase58() === ER_DELEGATION_PROGRAM_ID) {
        delegatedCount++;
        status = c.warn('◐ delegated');
      } else {
        unknownCount++;
        status = c.faint(`? owner ${info.owner.toBase58().slice(0, 8)}…`);
      }
      rows.push({ label: cu.symbol, value: status });
    }

    const summaryParts: string[] = [];
    if (readyCount > 0) summaryParts.push(c.long(`${readyCount} ready`));
    if (delegatedCount > 0) summaryParts.push(c.warn(`${delegatedCount} delegated`));
    if (unknownCount > 0) summaryParts.push(c.faint(`${unknownCount} unknown`));

    rows.push({ label: '', value: '' });
    rows.push({ label: 'Summary', value: summaryParts.join('  ·  ') });
    if (delegatedCount > 0) {
      rows.push({
        label: '',
        value: c.faint('delegated custodies will hit Anchor 3007 on withdraw — usually self-resolves in minutes'),
      });
    }

    return {
      success: true,
      message: renderCard({
        status: 'Withdraw Status',
        tone: 'info',
        subtitle: `${DIAMOND}  ${c.muted(`${custodies.length} custodies · ${client.network}`)}`,
        rows,
        columns: 1,
      }),
      data: { ready: readyCount, delegated: delegatedCount, unknown: unknownCount },
    };
  },
};

/**
 * Background watcher: poll withdraw status until any of the user's interesting
 * custodies (the ones they currently hold a balance in) flips to ready, then
 * notify the REPL. Runs as a fire-and-forget timer; exits on first ready hit
 * or after a hard cap. The CLI command `withdraw watch` is a thin shim that
 * arms this watcher.
 */
export const magicWithdrawWatch: ToolDefinition = {
  name: 'magicWithdrawWatch',
  description: 'Background-poll withdraw readiness; notify when a delegated custody flips ready.',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const wrap = client as unknown as { l1Connection: import('@solana/web3.js').Connection; programId: PublicKey };
    const flashProgramId = wrap.programId.toBase58();

    const balances = await client.getAvailableBalances().catch(() => new Map());
    const heldSymbols = new Set<string>();
    for (const [sym, bal] of balances) {
      if (bal.deposits > 0 || bal.pendingCredits > 0) heldSymbols.add(sym);
    }
    if (heldSymbols.size === 0) {
      return { success: true, message: c.muted('  no held balances to watch — withdraw is a no-op') };
    }

    // Start the poll. We poll every 30s, give up after 30 minutes.
    const POLL_MS = 30_000;
    const MAX_POLLS = 60;
    let polls = 0;
    const watchedKeys = client.poolConfig.custodies
      .filter((cu) => heldSymbols.has(cu.symbol))
      .map((cu) => ({ symbol: cu.symbol, key: cu.custodyAccount }));

    const tick = async (): Promise<boolean> => {
      polls++;
      try {
        const infos = await wrap.l1Connection.getMultipleAccountsInfo(
          watchedKeys.map((w) => w.key),
          'confirmed',
        );
        const ready = watchedKeys
          .map((w, i) => ({ symbol: w.symbol, ready: infos[i]?.owner.toBase58() === flashProgramId }))
          .filter((r) => r.ready);
        if (ready.length > 0) {
          process.stdout.write(
            `\n  ${c.long('●')} ${c.primary.bold('withdraw watcher:')} ` +
            `${ready.map((r) => r.symbol).join(', ')} ${c.long('ready')} — try ` +
            `${c.cyan(`withdraw ${ready[0].symbol.toLowerCase()} max`)}\n`,
          );
          return true;
        }
      } catch { /* skip */ }
      return false;
    };

    const arm = (): void => {
      const t = setInterval(async () => {
        if (await tick()) {
          clearInterval(t);
          return;
        }
        if (polls >= MAX_POLLS) {
          clearInterval(t);
          process.stdout.write(`\n  ${c.faint('withdraw watcher: stopped after 30 min — re-arm with `withdraw watch`')}\n`);
        }
      }, POLL_MS);
      t.unref?.();
    };
    arm();

    return {
      success: true,
      message: renderCard({
        status: 'Withdraw Watcher',
        tone: 'info',
        subtitle: `${DIAMOND}  ${c.muted(`watching ${heldSymbols.size} custodies · 30s poll · 30 min cap`)}`,
        columns: 1,
        rows: [...heldSymbols].map((s) => ({ label: s, value: c.faint('polling…') })),
      }),
    };
  },
};

export const magicWithdraw: ToolDefinition = {
  name: 'magicWithdraw',
  description: 'Withdraw from the vault. args: symbol-or-mint, amount (human units OR "max").',
  parameters: z.object({
    token: z.string(),
    // Accept either a positive number (human units) or the literal "max" to
    // pull the full available basket balance.
    amount: z.union([z.number().positive(), z.literal('max')]),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const tokenArg = String(params.token);

    let mintPk: PublicKey;
    let decimals: number;
    let symbol: string;
    const cust = client.poolConfig.custodies.find((c) => c.symbol === tokenArg.toUpperCase());
    if (cust) {
      mintPk = cust.mintKey;
      decimals = cust.decimals;
      symbol = cust.symbol;
    } else {
      try {
        mintPk = new PublicKey(tokenArg);
      } catch {
        return { success: false, message: `Unknown token '${tokenArg}'.` };
      }
      const resolved = client.poolConfig.custodies.find((c) => c.mintKey.equals(mintPk));
      if (!resolved) {
        return { success: false, message: `Mint ${mintPk.toBase58()} is not a custody in Pool.0.` };
      }
      decimals = resolved.decimals;
      symbol = resolved.symbol;
    }

    // Resolve "max" → live available balance. We round DOWN to the dust
    // boundary at the token's native decimals so the on-chain raw amount is
    // safely ≤ available; otherwise a tiny rounding-up could push the
    // withdraw past the basket's free balance and trip InsufficientAvailable.
    let amountHuman: number;
    if (params.amount === 'max') {
      const balances = await client.getAvailableBalances();
      const avail = balances.get(symbol)?.available ?? 0;
      if (!Number.isFinite(avail) || avail <= 0) {
        return { success: false, message: `No ${symbol} available to withdraw (balance is 0).` };
      }
      // Round down at token-decimal granularity to dodge float drift.
      const tickSize = 10 ** -decimals;
      amountHuman = Math.floor(avail / tickSize) * tickSize;
      if (amountHuman <= 0) {
        return { success: false, message: `Available ${symbol} (${avail}) is below the minimum withdrawable unit.` };
      }
    } else {
      amountHuman = params.amount as number;
    }

    const amountRaw = BigInt(Math.floor(amountHuman * 10 ** decimals));
    const result = await client.withdraw(mintPk, amountRaw);
    // Sentinel signatures the recovery paths use when the on-chain tx
    // landed but the SDK's polling couldn't observe the confirmation in
    // time. These are NOT real signatures — never render them as Solscan
    // URLs (`/tx/expired-but-landed` would 404).
    const SENTINELS = new Set(['already-landed', 'expired-but-landed']);
    const isSentinel = (sig: string): boolean => SENTINELS.has(sig);
    const reqSentinel = isSentinel(result.requestSig);
    const settleSentinel = isSentinel(result.settleSig);
    const recoveredFromExpiry =
      result.requestSig === 'expired-but-landed' || result.settleSig === 'expired-but-landed';
    const recoveredFromAlreadyProcessed =
      result.requestSig === 'already-landed' || result.settleSig === 'already-landed';

    const sigLines: string[] = [];
    if (reqSentinel && settleSentinel) {
      // Both legs took the recovery path. Funds moved (chain-truth verified)
      // but we don't have a clean explorer link — say so in plain text.
      sigLines.push(
        `  ${c.muted('note')}        ${
          recoveredFromExpiry
            ? 'RPC poll timed out — chain confirms funds moved (run `magic history` for the audit-log signature)'
            : 'first-attempt tx already on-chain — funds in your wallet'
        }`,
      );
    } else {
      // Only render explorer URLs for real signatures.
      if (reqSentinel) sigLines.push(`  ${c.muted('Request')}     ${c.faint('(recovered via chain-truth check)')}`);
      else sigLines.push(`  ${c.muted('Request')}     ${c.muted(solscanTx(result.requestSig, client.network))}`);
      if (settleSentinel) sigLines.push(`  ${c.muted('Settle')}      ${c.faint('(recovered via chain-truth check)')}`);
      else sigLines.push(`  ${c.muted('Settle')}      ${c.muted(solscanTx(result.settleSig, client.network))}`);
    }
    return {
      success: true,
      message: [
        '',
        chalk.green('  Withdrawal Complete'),
        chalk.dim('  ─────────────────'),
        `  Token:             ${chalk.cyan(symbol)}`,
        `  Amount:            ${amountHuman} ${symbol}`,
        `  Mint:              ${mintPk.toBase58()}`,
        ...sigLines,
        '',
      ].join('\n'),
      // Don't expose sentinels through txSignature — downstream consumers
      // (history, audit log) treat them as real sigs and break Solscan links.
      txSignature: settleSentinel ? '' : result.settleSig,
      data: {
        amount: amountHuman,
        symbol,
        recoveredFromExpiry,
        recoveredFromAlreadyProcessed,
      },
    };
  },
};

/**
 * Open a position — symbol-driven via the SDK.
 * Args:
 *   - market: target asset symbol (e.g. "SOL")
 *   - side: "long" or "short"
 *   - collateral: USDC amount in human units (e.g. 100 = $100 USDC)
 *   - leverage: integer multiplier (e.g. 5 = 5x)
 *   - collateralToken (optional): default "USDC"
 */
export const magicOpen: ToolDefinition = {
  name: 'magicOpen',
  description: 'Open a position by symbol. args: market, side, collateral, leverage, [tp?, sl?, collateralToken?].',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    collateral: z.number().positive(),
    leverage: z.number().positive(),
    tp: z.number().positive().optional(),
    sl: z.number().positive().optional(),
    collateralToken: z.string().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const targetMarket = String(params.market).toUpperCase();
    const targetSide = params.side as TradeSide;
    const collateral = params.collateral as number;
    const leverage = params.leverage as number;
    const sizeUsd = collateral * leverage;

    // If the user already has an open position on this (market, side), the
    // program rejects a second `open`. Re-route to `increase` so they can
    // grow the existing position instead of getting a confusing error.
    let existing: Awaited<ReturnType<typeof client.getPositions>>[number] | undefined;
    try {
      const positions = await client.getPositions();
      existing = positions.find(
        (p) => p.market.toUpperCase() === targetMarket && String(p.side).toLowerCase() === targetSide,
      );
    } catch {
      /* fail open — fall through to normal open path */
    }

    if (existing) {
      // Pre-check basket has enough free USDC for the additional collateral.
      // The program would otherwise accept the tx and fail it on-chain with
      // InsufficientBalance — the user sees a 'Position Increased' card,
      // then a watcher message saying the trade didn't land. Better to
      // refuse upfront with a clear suggestion.
      try {
        const balances = await client.getAvailableBalances();
        const stable = balances.get('USDC')?.available ?? 0;
        // 1% headroom for fees/oracle drift. Below this we refuse.
        const headroom = Math.max(0.01, collateral * 0.01);
        if (Number.isFinite(stable) && stable + headroom < collateral) {
          const safeMax = Math.max(0, stable - headroom);
          return {
            success: false,
            message:
              `Cannot increase ${targetMarket} ${targetSide} by $${collateral.toFixed(2)} collateral — ` +
              `only $${stable.toFixed(2)} USDC is free in the basket. ` +
              `Try at most $${safeMax.toFixed(2)} or run \`vault\` to see the breakdown.`,
          };
        }
      } catch { /* fail-open: don't block trade if balance read fails */ }

      const r = await client.increasePosition(targetMarket, targetSide, sizeUsd, collateral);
      const newSize = existing.sizeUsd + sizeUsd;
      const newColl = existing.collateralUsd + collateral;
      const newLev = newColl > 0 ? newSize / newColl : 0;
      const sideColor = targetSide === TradeSide.Long ? c.long : c.short;

      // Optionally attach TP/SL to the (now-larger) position. Each is its own
      // ER tx with rate-limit cooldowns — done in background-ish style with
      // best-effort error reporting.
      const triggerNotes: string[] = [];
      if (params.tp || params.sl) {
        if (params.tp) {
          try { await client.placeTrigger(targetMarket, targetSide, params.tp as number, false); }
          catch (err) { triggerNotes.push(`TP attach failed: ${getErrorMessage(err)}`); }
        }
        if (params.sl) {
          try { await client.placeTrigger(targetMarket, targetSide, params.sl as number, true); }
          catch (err) { triggerNotes.push(`SL attach failed: ${getErrorMessage(err)}`); }
        }
      }

      const rows = [
        // formatUsdExact for user-visible precise values — matches the
        // pre-trade confirm preview rather than collapsing to K/M.
        { label: 'Existing',   value: c.muted(`${formatUsdExact(existing.sizeUsd)} @ ${existing.leverage.toFixed(2)}x`) },
        { label: 'Added size', value: c.long(`+${formatUsdExact(sizeUsd)}`) },
        { label: 'Added coll', value: c.long(`+${formatUsdExact(collateral)}`) },
        { label: 'New size',   value: c.primary.bold(formatUsdExact(newSize)) },
        { label: 'New coll',   value: c.primary.bold(formatUsdExact(newColl)) },
        { label: 'New lev',    value: c.primary(`${newLev.toFixed(2)}x`) },
      ];
      if (params.tp) rows.push({ label: 'Take Profit', value: c.long(formatPrice(params.tp as number)) });
      if (params.sl) rows.push({ label: 'Stop Loss',   value: c.short(formatPrice(params.sl as number)) });

      let card = renderCard({
        status: 'Position Increased',
        tone: 'open',
        subtitle: `${c.primary.bold(targetMarket)}  ${sideColor.bold(targetSide.toUpperCase())}  ${DOT}  ${c.muted('merged with existing')}`,
        columns: 1,
        rows,
        url: solscanTx(r.txSignature, client.network),
      });
      if (triggerNotes.length > 0) {
        card += '\n' + triggerNotes.map((n) => `  ${c.warn('⚠')} ${c.muted(n)}`).join('\n') + '\n';
      }
      return { success: true, message: card, txSignature: r.txSignature, data: { merged: true, existing, added: { sizeUsd, collateral } } };
    }

    // No existing position — normal atomic open + (optional) inline TP/SL.
    const result = await client.openPosition(
      targetMarket,
      targetSide,
      collateral,
      leverage,
      params.collateralToken as string | undefined,
      params.tp as number | undefined,
      params.sl as number | undefined,
    );

    const liqStr = result.liquidationPrice && result.liquidationPrice > 0 ? chalk.yellow(formatPrice(result.liquidationPrice)) : chalk.dim('N/A');
    // Distance-to-liq as % of entry. Mirrors the official UI's risk pill.
    let distancePct = 0;
    if (
      Number.isFinite(result.entryPrice) && result.entryPrice > 0 &&
      Number.isFinite(result.liquidationPrice) && result.liquidationPrice > 0
    ) {
      const sideStr = String(params.side).toLowerCase();
      const raw = sideStr === 'long'
        ? (result.entryPrice - result.liquidationPrice) / result.entryPrice
        : (result.liquidationPrice - result.entryPrice) / result.entryPrice;
      distancePct = Math.max(0, raw) * 100;
    }
    const distanceColor = distancePct >= 30 ? c.long : distancePct >= 15 ? c.warn : c.short;
    const rows: Array<{ label: string; value: string }> = [
      { label: 'Entry', value: chalk.bold(formatPrice(result.entryPrice)) },
      { label: 'Liquidation', value: liqStr },
    ];
    if (distancePct > 0) {
      rows.push({ label: 'Dist to Liq', value: distanceColor(`${distancePct.toFixed(2)}%`) });
    }
    rows.push(
      // formatUsdExact (no K/M/B collapse) so the post-trade card matches the
      // pre-trade confirm preview — a user opening $5,432 collateral sees the
      // same $5,432.00 in both places, never $5.43K.
      { label: 'Size', value: chalk.bold(formatUsdExact(result.sizeUsd)) },
      { label: 'Collateral', value: formatUsdExact(collateral) },
    );
    // Open fee from the canonical SDK quote — now wired through OpenPositionResult.
    if (typeof result.feeUsd === 'number' && result.feeUsd > 0) {
      // Prefix with `≈` when the fee was synthesized locally (4 bp model)
      // rather than returned by the SDK simulate path. The user shouldn't
      // reconcile a synthesized fee against the chain to the cent.
      const feeStr = formatUsdExact(result.feeUsd);
      rows.push({
        label: 'Open Fee',
        value: result.feeIsEstimate ? c.muted(`≈ ${feeStr}`) : c.muted(feeStr),
      });
    }
    // Swap-required indicator — when the user paid in a token different from
    // the lock token, the program does an internal swap with extra slippage.
    if (result.swapRequired && result.lockSymbol) {
      const payToken = String(params.collateralToken ?? 'USDC').toUpperCase();
      rows.push({
        label: 'Swap',
        value: c.warn(`${payToken} → ${result.lockSymbol}`),
      });
    }
    if (params.tp) rows.push({ label: 'Take Profit', value: c.long(formatPrice(params.tp as number)) });
    if (params.sl) rows.push({ label: 'Stop Loss',   value: c.short(formatPrice(params.sl as number)) });

    return {
      success: true,
      message: renderCard({
        status: 'Position Opened',
        tone: 'open',
        subtitle: marketHeader(targetMarket, String(params.side), leverage),
        rows,
        url: solscanTx(result.txSignature, client.network),
      }),
      txSignature: result.txSignature,
      data: { result },
    };
  },
};

export const magicClose: ToolDefinition = {
  name: 'magicClose',
  description: 'Close a position by symbol. args: market, side, receiveToken?.',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    receiveToken: z.string().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const result = await client.closePosition(
      params.market as string,
      params.side as TradeSide,
      params.receiveToken as string | undefined,
    );
    const pnlColor = result.pnl >= 0 ? chalk.green : chalk.red;
    const card = renderCard({
      status: 'Position Closed',
      tone: 'close',
      subtitle: marketHeader(String(params.market), String(params.side)),
      rows: [{ label: 'PnL', value: chalk.bold(pnlColor(formatUsd(result.pnl))) }],
      url: solscanTx(result.txSignature, client.network),
    });
    return {
      success: true,
      message: card,
      txSignature: result.txSignature,
      data: { result },
    };
  },
};

export const magicAddCollateral: ToolDefinition = {
  name: 'magicAddCollateral',
  description: 'Add collateral to an open position. args: market, side, amount, token? (defaults USDC; SOL/BTC/etc. supported).',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    amount: z.number().positive(),
    token: z.string().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const tokenSymbol = (params.token as string | undefined)?.toUpperCase();
    const result = await client.addCollateral(
      params.market as string,
      params.side as TradeSide,
      params.amount as number,
      tokenSymbol,
    );
    const sym = String(params.market).toUpperCase();
    const sideStr = String(params.side);
    const sideColor = sideStr === 'long' ? c.long : c.short;
    // Format the amount in token-native units when not USDC, else USD.
    const amountLabel = tokenSymbol && tokenSymbol !== 'USDC'
      ? c.long(`+${(params.amount as number).toLocaleString(undefined, { maximumFractionDigits: 6 })} ${tokenSymbol}`)
      : c.long(`+${formatUsd(params.amount as number)}`);
    return {
      success: true,
      message: renderCard({
        status: 'Collateral Added',
        tone: 'open',
        subtitle: `${c.primary.bold(sym)}  ${sideColor.bold(sideStr.toUpperCase())}`,
        columns: 1,
        rows: [
          { label: 'Amount', value: amountLabel },
          { label: 'Asset',  value: c.primary(tokenSymbol ?? 'USDC') },
        ],
        url: solscanTx(result.txSignature, client.network),
      }),
      txSignature: result.txSignature,
    };
  },
};

export const magicRemoveCollateral: ToolDefinition = {
  name: 'magicRemoveCollateral',
  description: 'Remove USD collateral from an open position. args: market, side, amount (USD), token? (payout asset, defaults USDC).',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    amount: z.number().positive(),
    token: z.string().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const tokenSymbol = (params.token as string | undefined)?.toUpperCase();
    const result = await client.removeCollateral(
      params.market as string,
      params.side as TradeSide,
      params.amount as number,
      tokenSymbol,
    );
    const sym = String(params.market).toUpperCase();
    const sideStr = String(params.side);
    const sideColor = sideStr === 'long' ? c.long : c.short;
    return {
      success: true,
      message: renderCard({
        status: 'Collateral Removed',
        tone: 'close',
        subtitle: `${c.primary.bold(sym)}  ${sideColor.bold(sideStr.toUpperCase())}`,
        columns: 1,
        rows: [{ label: 'Amount', value: c.short(`-${formatUsd(params.amount as number)}`) }],
        url: solscanTx(result.txSignature, client.network),
      }),
      txSignature: result.txSignature,
    };
  },
};

/**
 * Report the spot price for a market via the on-chain oracle, plus the oracle
 * account pubkey so the user can cross-check on Solscan/Pyth/etc.
 */
export const magicPrice: ToolDefinition = {
  name: 'magicPrice',
  description: 'Query on-chain oracle price for a market and show the oracle account so it can be verified externally.',
  parameters: z.object({ market: z.string() }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const sym = String(params.market).toUpperCase();
    const cust = client.poolConfig.custodies.find((c) => c.symbol === sym);
    if (!cust) {
      return { success: false, message: `Unknown market '${sym}'. Run \`markets\` to see available symbols.` };
    }
    const price = await client.fetchOraclePrice(sym).catch((err) => {
      throw new Error(`oracle read failed: ${getErrorMessage(err)}`);
    });
    const lines = [
      '',
      chalk.cyan(`  ${sym} on Pool.0`),
      chalk.dim('  ─────────────────'),
      `  Spot Price:        ${formatPrice(price)}`,
      `  Custody:           ${cust.custodyAccount.toBase58()}`,
      `    → solscan:       ${solscanAcct(cust.custodyAccount.toBase58(), client.network)}`,
      `  Internal Oracle:   ${cust.intOracleAccount.toBase58()}`,
      `    → solscan:       ${solscanAcct(cust.intOracleAccount.toBase58(), client.network)}`,
      `  External Oracle:   ${cust.extOracleAccount.toBase58()}  ${chalk.dim(`(${cust.pythTicker})`)}`,
      `    → solscan:       ${solscanAcct(cust.extOracleAccount.toBase58(), client.network)}`,
      '',
      chalk.dim('  Cross-check: paste the oracle account into pyth.network or solscan to see the same price.'),
      '',
    ];
    return { success: true, message: lines.join('\n'), data: { symbol: sym, price, custody: cust.custodyAccount.toBase58() } };
  },
};

/**
 * Show the user's vault state per token: gross deposit, locked in positions,
 * and what's actually available for new trades. Faster + more focused than
 * `magic verify` which is the full audit view.
 */
export const magicVault: ToolDefinition = {
  name: 'magicVault',
  description: 'Show vault balance per token (deposits, locked, available).',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const balances = await client.getAvailableBalances();
    const sep = chalk.dim('  ─────────────────────────────────────');

    if (balances.size === 0) {
      return {
        success: true,
        message: [
          '',
          chalk.cyan('  💰 Vault'),
          sep,
          chalk.dim('  empty — run `deposit USDC <amount>` to fund'),
          '',
        ].join('\n'),
      };
    }

    // Vault — single Available column per token. The full UDL / debits /
    // pending breakdown is intentionally hidden from this view; it's noisy
    // and confusing for the common case. Use `account` for the V2-mirror
    // side-by-side or read the on-chain basket directly if you need the
    // breakdown.
    let totalAvailUsd = 0;
    const rows: Array<{ label: string; value: string }> = [];
    for (const [sym, bal] of balances) {
      const dec = bal.decimals;
      const fmt = (n: number) => (dec === 6 ? n.toFixed(2) : n.toFixed(6));
      const isStable = client.poolConfig.tokens.find((t) => t.symbol === sym)?.isStable;
      if (isStable) totalAvailUsd += bal.available;
      const value = bal.available > 0.0001
        ? c.primary.bold(isStable ? `$${fmt(bal.available)}` : fmt(bal.available))
        : c.faint(isStable ? '$0.00' : '0.0000');
      rows.push({ label: sym, value });
    }
    rows.push({ label: '', value: '' });
    rows.push({
      label: 'Stable USD',
      value: `${c.primary.bold(formatUsd(totalAvailUsd))} ${c.muted('available')}`,
    });
    return {
      success: true,
      message: renderCard({
        status: 'Vault',
        tone: 'info',
        subtitle: `${DIAMOND}  ${c.muted(`${balances.size} tokens · ${client.network}`)}`,
        rows,
        columns: 1,
      }),
      data: { balances: Object.fromEntries(balances) },
    };
  },
};

/**
 * Account view — Flash Account (basket) balances side-by-side with wallet
 * balances, the CLI mirror of the V2 UI's Account tab. The "actions" are the
 * existing `deposit` / `withdraw` verbs you already type.
 */
export const magicAccount: ToolDefinition = {
  name: 'magicAccount',
  description: 'Show Flash Account (basket) and wallet balances side-by-side per token.',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);

    // Determine which tokens we actually need to render before we fan out
    // oracle reads — keeps cold cost to one fetch per non-stable lock symbol
    // even on a fresh process. Lock custodies = the only depositable tokens.
    const lockCustodies = new Set<string>();
    for (const m of client.poolConfig.markets) {
      const lockCu = client.poolConfig.custodies.find((cu) => cu.custodyAccount.equals(m.collateralCustody));
      if (lockCu) lockCustodies.add(lockCu.symbol);
    }
    const poolSymbols = [...lockCustodies];
    const stableSet = new Set(
      client.poolConfig.custodies.filter((cu) => cu.isStable).map((cu) => cu.symbol),
    );
    const sorted = poolSymbols.sort((a, b) => {
      const aS = stableSet.has(a) ? 0 : 1;
      const bS = stableSet.has(b) ? 0 : 1;
      return aS - bS || a.localeCompare(b);
    });

    // Two-phase fetch: balances first (cheap), then oracle quotes ONLY for
    // tokens with a non-zero balance. The public mainnet RPC chokes (429s)
    // when a single command issues 7+ simulate-based oracle reads in
    // parallel; most of those reads are for tokens the user holds zero of
    // anyway, so they're pure waste. Skipping zero-balance oracle calls cuts
    // the typical case from N reads to 1-2.
    const [basket, walletBalances] = await Promise.all([
      client.getAvailableBalances(),
      context.walletManager.getTokenBalances().catch(() => ({ sol: 0, tokens: [] })),
    ]);

    // Index wallet by symbol HERE (early) so the held-token check below
    // can read it.
    const walletBySymbol = new Map<string, number>();
    walletBySymbol.set('SOL', walletBalances.sol);
    if (walletBalances.tokens) {
      for (const t of walletBalances.tokens) {
        const sym = t.symbol === 'WSOL' ? 'SOL' : t.symbol;
        walletBySymbol.set(sym, (walletBySymbol.get(sym) ?? 0) + t.amount);
      }
    }

    const nonStable = sorted.filter((s) => !stableSet.has(s));
    const heldNonStable = nonStable.filter((s) => {
      const flash = basket.get(s)?.available ?? 0;
      const wal = walletBySymbol.get(s) ?? 0;
      return flash > 0 || wal > 0;
    });
    // fetchOraclePrice's cache de-dupes anything we DID query during this
    // process so back-to-back `account` calls cost zero extra RPC.
    const oraclePrices = await Promise.all(
      heldNonStable.map((s) => client.fetchOraclePrice(s).catch(() => 0)),
    );
    const priceBySymbol = new Map<string, number>();
    heldNonStable.forEach((s, i) => priceBySymbol.set(s, oraclePrices[i] ?? 0));

    // Per-token brand colors — picks up the V2 UI's vibe (USDC teal, SOL purple,
    // BTC orange, etc.). Falls back to primary white for unknown symbols.
    const TOKEN_COLOR: Record<string, (s: string) => string> = {
      USDC: c.cyan, USDT: c.cyan,
      SOL:  c.purple, ETH: c.blue, BTC: c.warn,
      HYPE: c.lime,
      SPY:  c.short, AAPL: c.short, AMZN: c.short, NVDA: c.short, TSLA: c.short,
      ZEC:  c.yellow, BNB: c.yellow,
      XAU:  c.yellow, XAG: c.muted,
    };
    const colorFor = (sym: string): ((s: string) => string) => TOKEN_COLOR[sym] ?? c.primary;

    // Sub-cent amounts ($0.005 floor) are dust. Showing 6-decimal values for
    // 0.000032 SOL is confusing — it implies meaningful state when the amount
    // is worthless. Hide as a single dim em dash; the raw value is still in
    // the structured `data` payload for any caller that wants the precise
    // number.
    const DUST_USD = 0.005;
    const fmtCell = (
      tokenAmount: number,
      symbol: string,
      decimals: number,
      isStable: boolean,
    ): string => {
      if (!Number.isFinite(tokenAmount) || tokenAmount === 0) {
        return c.faint('—');
      }
      // Stable: token amount IS the USD value.
      if (isStable) {
        if (tokenAmount < DUST_USD) return c.faint('—');
        return c.primary.bold(`$${tokenAmount.toFixed(2)}`);
      }
      // Non-stable: show raw token amount + USD in muted parens.
      const px = priceBySymbol.get(symbol) ?? 0;
      const usd = tokenAmount * px;
      if (usd > 0 && usd < DUST_USD) return c.faint('—');
      const tokenDecimals = decimals === 6 ? 4 : 6;
      const tokenStr = tokenAmount.toFixed(tokenDecimals);
      const usdStr = px > 0 ? `  ${c.muted(`$${usd.toFixed(2)}`)}` : '';
      return c.primary.bold(tokenStr) + usdStr;
    };

    // Column widths: vlen-aware via `pad` so ANSI codes don't break alignment.
    const COL_TOKEN = 12;
    const COL_FLASH = 28;
    const COL_WALLET = 28;

    let totalFlashUsd = 0;
    let totalWalletUsd = 0;

    const tableLines: string[] = [];
    tableLines.push(
      pad(c.muted('Token'), COL_TOKEN) +
      pad(c.muted('Flash Account'), COL_FLASH) +
      c.muted('Wallet'),
    );
    tableLines.push(c.faint('─'.repeat(COL_TOKEN + COL_FLASH + COL_WALLET)));
    for (const sym of sorted) {
      const cust = client.poolConfig.custodies.find((cu) => cu.symbol === sym)!;
      const isStable = !!cust.isStable;
      const decimals = cust.decimals;
      const bal = basket.get(sym);
      const flashAvail = bal?.available ?? 0;
      const wallet = walletBySymbol.get(sym) ?? 0;

      // USD aggregation for the totals line (skip dust).
      if (Number.isFinite(flashAvail) && flashAvail > 0) {
        const usd = isStable ? flashAvail : flashAvail * (priceBySymbol.get(sym) ?? 0);
        if (usd >= DUST_USD) totalFlashUsd += usd;
      }
      if (Number.isFinite(wallet) && wallet > 0) {
        const usd = isStable ? wallet : wallet * (priceBySymbol.get(sym) ?? 0);
        if (usd >= DUST_USD) totalWalletUsd += usd;
      }

      const dot = colorFor(sym)('●');
      tableLines.push(
        pad(`${dot}  ${colorFor(sym).bind(null)(sym)}`, COL_TOKEN) +
        pad(fmtCell(flashAvail, sym, decimals, isStable), COL_FLASH) +
        fmtCell(wallet, sym, decimals, isStable),
      );
    }

    // Totals: a clean USD line at the bottom so the user can sanity-check
    // their net position at a glance, without having to mental-math each row.
    tableLines.push(c.faint('─'.repeat(COL_TOKEN + COL_FLASH + COL_WALLET)));
    tableLines.push(
      pad(c.muted('Σ USD'), COL_TOKEN) +
      pad(c.long.bold(`$${totalFlashUsd.toFixed(2)}`), COL_FLASH) +
      c.long.bold(`$${totalWalletUsd.toFixed(2)}`),
    );

    // Each table line becomes its own card row with empty label so the accent
    // bar precedes free-form text without the 14-char label gutter.
    const rows: { label: string; value: string }[] = tableLines.map((line) => ({
      label: '',
      value: line,
    }));
    rows.push({ label: '', value: '' });
    rows.push({
      label: '',
      value: `${c.long('⇣')}  ${c.long('deposit')}  ${c.muted('<token> <amount>')}     ${c.faint('wallet → Flash Account')}`,
    });
    rows.push({
      label: '',
      value: `${c.short('⇡')}  ${c.short('withdraw')} ${c.muted('<token> <amount>')}     ${c.faint('Flash Account → wallet')}`,
    });

    return {
      success: true,
      message: renderCard({
        status: 'Account',
        tone: 'info',
        subtitle: `${DIAMOND}  ${c.muted(`V2 mode · ${client.poolConfig.poolName}`)}`,
        columns: 1,
        rows,
      }),
      data: {
        flashAccount: Object.fromEntries(basket),
        wallet: Object.fromEntries(walletBySymbol),
        prices: Object.fromEntries(priceBySymbol),
        totalFlashUsd,
        totalWalletUsd,
      },
    };
  },
};

export const magicReverse: ToolDefinition = {
  name: 'magicReverse',
  description: 'Close current position and open opposite side. args: market, side; collateral & leverage default to existing position.',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    collateral: z.number().positive().optional(),
    leverage: z.number().positive().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);

    let collateral = params.collateral as number | undefined;
    let leverage = params.leverage as number | undefined;
    if (collateral === undefined || leverage === undefined) {
      const target = String(params.market).toUpperCase();
      const targetSide = String(params.side).toLowerCase() as TradeSide;
      const matches = (positions: Awaited<ReturnType<typeof client.getPositions>>) =>
        positions.find(
          (p) => p.market.toUpperCase() === target && String(p.side).toLowerCase() === targetSide,
        );

      let positions = await client.getPositions();
      let existing = matches(positions);
      // Only retry when the basket was empty — that's the ER-replication race.
      // If positions came back populated but didn't match, retry won't help.
      if (!existing && positions.length === 0) {
        await new Promise((r) => setTimeout(r, 500));
        positions = await client.getPositions();
        existing = matches(positions);
      }
      if (!existing) {
        const summary = positions.length === 0
          ? 'basket appears empty (ER may be lagging — try again in a moment)'
          : `basket has ${positions.length}: ${positions.map((p) => `${p.market}/${p.side}`).join(', ')}`;
        return {
          success: false,
          message: `No open ${params.side} position on ${target}. ${summary}. Or pass collateral & leverage explicitly.`,
        };
      }
      collateral ??= existing.collateralUsd;
      // Guard against div-by-zero. A position with collateralUsd=0 means the
      // on-chain state is corrupt or the position has already been fully
      // liquidated. Either way we can't derive leverage from it.
      if (leverage === undefined) {
        if (!Number.isFinite(existing.collateralUsd) || existing.collateralUsd <= 0) {
          return {
            success: false,
            message: `Cannot infer leverage for ${target} ${params.side}: existing position has zero or invalid collateral. Pass leverage explicitly.`,
          };
        }
        leverage = existing.sizeUsd / existing.collateralUsd;
      }
    }

    const result = await client.reversePositionAtomic(
      params.market as string,
      params.side as TradeSide,
      collateral,
      leverage,
    );

    const market = String(params.market).toUpperCase();
    const oldSideUpper = String(params.side).toUpperCase();
    const newSideUpper = result.newSide.toUpperCase();
    const sideColor = result.newSide === 'long' ? c.long : c.short;
    const subtitle = `${c.muted(oldSideUpper)} ${c.muted('→')} ${sideColor.bold(newSideUpper)} ${DOT} ${c.muted(`${leverage.toFixed(2)}x`)}`;
    const liq = result.liquidationPrice > 0 ? c.warn(`$${result.liquidationPrice.toFixed(4)}`) : c.muted('—');

    return {
      success: true,
      message: renderCard({
        status: 'Position Reversed',
        tone: 'info',
        subtitle: `${c.primary.bold(market)}  ${subtitle}`,
        columns: 1,
        rows: [
          { label: 'Entry',       value: c.primary(`$${result.entryPrice.toFixed(4)}`) },
          { label: 'Liquidation', value: liq },
          { label: 'Size',        value: c.primary(formatUsdExact(result.sizeUsd)) },
          { label: 'Collateral',  value: c.primary(formatUsdExact(collateral)) },
        ],
        url: solscanTx(result.txSignature, client.network),
      }),
      txSignature: result.txSignature,
    };
  },
};

export const magicPartialClose: ToolDefinition = {
  name: 'magicPartialClose',
  description: 'Close part of a position. args: market, side, sizeUsd OR sizePercent.',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    sizeUsd: z.number().positive().optional(),
    sizePercent: z.number().positive().max(100).optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const market = params.market as string;
    const side = params.side as TradeSide;

    // Resolve size — explicit USD wins; otherwise compute from percent of
    // the existing position's current size.
    let sizeUsd = params.sizeUsd as number | undefined;
    if (sizeUsd === undefined) {
      const pct = params.sizePercent as number | undefined;
      if (pct === undefined) {
        return { success: false, message: 'Specify either `sizeUsd` or `sizePercent`. e.g. `partial SOL long 5` or `close 50% of SOL long`.' };
      }
      const positions = await client.getPositions();
      const existing = positions.find(
        (p) => p.market.toUpperCase() === market.toUpperCase() && String(p.side).toLowerCase() === side,
      );
      if (!existing) {
        return { success: false, message: `No open ${side} position on ${market.toUpperCase()} to partial-close.` };
      }
      sizeUsd = (existing.sizeUsd * pct) / 100;
      if (sizeUsd <= 0) return { success: false, message: `Computed close size is zero (position size $${existing.sizeUsd.toFixed(2)}, ${pct}%).` };
    }

    const r = await client.decreasePosition(market, side, sizeUsd);
    const sym = market.toUpperCase();
    const sideColor = side === 'long' ? c.long : c.short;
    return {
      success: true,
      message: renderCard({
        status: 'Position Partial Close',
        tone: 'close',
        subtitle: `${c.primary.bold(sym)}  ${sideColor.bold(side.toUpperCase())}`,
        columns: 1,
        rows: [{ label: 'Closed', value: c.short(`-${formatUsd(sizeUsd)}`) }],
        url: solscanTx(r.txSignature, client.network),
      }),
      txSignature: r.txSignature,
    };
  },
};

export const magicCloseAll: ToolDefinition = {
  name: 'magicCloseAll',
  description: 'Close every open position at market.',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const positions = await client.getPositions();
    if (positions.length === 0) {
      return {
        success: true,
        message: renderCard({
          status: 'Close All',
          tone: 'info',
          subtitle: c.muted('no open positions'),
          columns: 1,
          rows: [{ label: '', value: c.muted('Nothing to close.') }],
        }),
      };
    }
    // Sleep until the signing-guard's min-delay window has cleared before
    // each close. Without this, the 2nd / 3rd / Nth close would slam into
    // the 1s rate limit and fail siblings — forcing the user to retype
    // `close all` over and over. waitForRateLimit is what the SDK uses
    // internally for composite operations like reverse for exactly this
    // reason.
    const { getSigningGuard } = await import('../security/signing-guard.js');
    const guard = getSigningGuard();

    const results: { market: string; side: string; ok: boolean; sig?: string; reason?: string }[] = [];
    for (const p of positions) {
      try {
        await guard.waitForRateLimit();
        const r = await client.closePosition(p.market, p.side as TradeSide);
        results.push({ market: p.market, side: p.side, ok: true, sig: r.txSignature });
      } catch (err) {
        results.push({ market: p.market, side: p.side, ok: false, reason: getErrorMessage(err) });
      }
    }
    const ok = results.filter((r) => r.ok).length;
    const failed = results.length - ok;
    const rows = results.map((r) => {
      const sideColor = r.side === 'long' ? c.long : c.short;
      const status = r.ok ? c.long('✔ closed') : c.short(`✖ ${r.reason ?? 'failed'}`);
      return {
        label: `${c.primary.bold(r.market.padEnd(7))} ${sideColor.bold(r.side.toUpperCase())}`,
        value: status,
      };
    });
    return {
      success: failed === 0,
      message: renderCard({
        status: failed === 0 ? 'All Closed' : 'Close All Partial',
        tone: failed === 0 ? 'close' : 'warn',
        subtitle: `${DIAMOND}  ${c.muted(`${ok}/${results.length} closed${failed ? ` · ${failed} failed` : ''}`)}`,
        columns: 1,
        rows,
      }),
      data: { results },
    };
  },
};

export const magicIncrease: ToolDefinition = {
  name: 'magicIncrease',
  description: 'Add to position size. args: market, side, sizeUsd, addCollateralUsd?.',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    sizeUsd: z.number().positive(),
    addCollateralUsd: z.number().nonnegative().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const sym = String(params.market).toUpperCase();
    const sideStr = String(params.side);
    const targetSide = params.side as TradeSide;
    const addSize = params.sizeUsd as number;
    const addColl = (params.addCollateralUsd as number | undefined) ?? 0;

    // Pull existing position so we can show the full Existing / Added / New
    // breakdown — same shape the open→increase auto-redirect produces. Bare
    // `increase` used to show only one line which made it hard to verify the
    // resulting size/leverage.
    let existing: Awaited<ReturnType<typeof client.getPositions>>[number] | undefined;
    try {
      const positions = await client.getPositions();
      existing = positions.find(
        (p) => p.market.toUpperCase() === sym && String(p.side).toLowerCase() === sideStr,
      );
    } catch { /* fall through — render whatever we have */ }

    const r = await client.increasePosition(sym, targetSide, addSize, addColl);

    const sideColor = sideStr === 'long' ? c.long : c.short;
    const rows: Array<{ label: string; value: string }> = [];
    if (existing) {
      rows.push({ label: 'Existing',   value: c.muted(`${formatUsd(existing.sizeUsd)} @ ${existing.leverage.toFixed(2)}x`) });
    }
    rows.push({ label: 'Added size', value: c.long(`+${formatUsd(addSize)}`) });
    if (addColl > 0) {
      rows.push({ label: 'Added coll', value: c.long(`+${formatUsd(addColl)}`) });
    }
    if (existing) {
      const newSize = existing.sizeUsd + addSize;
      const newColl = existing.collateralUsd + addColl;
      const newLev = newColl > 0 ? newSize / newColl : 0;
      rows.push({ label: 'New size',   value: c.primary.bold(formatUsd(newSize)) });
      if (addColl > 0) rows.push({ label: 'New coll',   value: c.primary.bold(formatUsd(newColl)) });
      rows.push({ label: 'New lev',    value: c.primary.bold(`${newLev.toFixed(2)}x`) });
    }

    return {
      success: true,
      message: renderCard({
        status: 'Position Increased',
        tone: 'open',
        subtitle: `${c.primary.bold(sym)}  ${sideColor.bold(sideStr.toUpperCase())}`,
        columns: 1,
        rows,
        url: solscanTx(r.txSignature, client.network),
      }),
      txSignature: r.txSignature,
    };
  },
};

export const magicPlaceLimit: ToolDefinition = {
  name: 'magicPlaceLimit',
  description: 'Place a limit order. args: market, side, limitPrice, collateral, leverage, tp?, sl?',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    limitPrice: z.number().positive(),
    collateral: z.number().positive(),
    leverage: z.number().positive(),
    tp: z.number().positive().optional(),
    sl: z.number().positive().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const r = await client.placeLimit(
      params.market as string,
      params.side as TradeSide,
      params.limitPrice as number,
      params.collateral as number,
      params.leverage as number,
      params.tp as number | undefined,
      params.sl as number | undefined,
    );
    const market = String(params.market).toUpperCase();
    const sideStr = String(params.side);
    const sideColor = sideStr === 'long' ? c.long : c.short;
    const lev = params.leverage as number;
    const subtitle = `${c.primary.bold(market)}  ${sideColor.bold(sideStr.toUpperCase())} ${DOT} ${c.muted(`${lev}x`)}`;

    const rows: Array<{ label: string; value: string }> = [
      { label: 'Limit Price',  value: c.primary(formatPrice(params.limitPrice as number)) },
      { label: 'Collateral',   value: c.primary(formatUsd(params.collateral as number)) },
      { label: 'Size',         value: c.primary(formatUsd((params.collateral as number) * lev)) },
    ];
    if (params.tp) rows.push({ label: 'Take Profit',  value: c.long(formatPrice(params.tp as number)) });
    if (params.sl) rows.push({ label: 'Stop Loss',    value: c.short(formatPrice(params.sl as number)) });

    return {
      success: true,
      message: renderCard({
        status: 'Limit Order Placed',
        tone: 'open',
        subtitle,
        columns: 1,
        rows,
        url: solscanTx(r.txSignature, client.network),
      }),
      txSignature: r.txSignature,
    };
  },
};

/**
 * Last `orders` listing — cached so the user can `cancel <N>` by global index
 * without re-typing market/side/orderId. Repopulated every time `orders` runs.
 */
interface CachedOrder {
  market: string;
  side: 'long' | 'short';
  kind: 'LIMIT' | 'TP' | 'SL';
  price: number;
  size: number;
  /** Per-kind order index on the program's basket slot (NOT the display index). */
  orderId: number;
}
let lastListedOrders: CachedOrder[] = [];

export const magicOrders: ToolDefinition = {
  name: 'magicOrders',
  description: 'Show open limit orders + take-profit / stop-loss triggers across all markets.',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const basket = (await client.fetchBasket()) as
      | { orders?: Array<{ market: PublicKey; order: {
          limitOrders?: Array<{ limitPrice: { price: BN; exponent: number }; sizeUsd?: BN; sizeAmount?: BN; takeProfitPrice?: { price: BN; exponent: number }; stopLossPrice?: { price: BN; exponent: number } }>;
          stopLossOrders?: Array<{ triggerPrice: { price: BN; exponent: number }; sizeUsd?: BN; sizeAmount?: BN }>;
          takeProfitOrders?: Array<{ triggerPrice: { price: BN; exponent: number }; sizeUsd?: BN; sizeAmount?: BN }>;
        } }> }
      | null;

    const slots = (basket?.orders ?? []) as NonNullable<typeof basket>['orders'];
    const items: { market: string; side: 'long' | 'short'; kind: 'LIMIT' | 'TP' | 'SL'; price: number; size: number; orderId: number; tp?: number; sl?: number }[] = [];

    if (slots) {
      for (const slot of slots) {
        const marketCfg = client.poolConfig.markets.find((m) => m.marketAccount.equals(slot.market));
        if (!marketCfg) continue;
        const targetCustody = client.poolConfig.custodies.find((c) => c.custodyAccount.equals(marketCfg.targetCustody));
        if (!targetCustody) continue;
        const sym = targetCustody.symbol;
        const side = (typeof marketCfg.side === 'string' ? marketCfg.side : Object.keys(marketCfg.side as object)[0]) as 'long' | 'short';
        const decimals = targetCustody.decimals;

        (slot.order.limitOrders ?? []).forEach((o, orderId) => {
          const price = priceToNumberLocal(o.limitPrice);
          if (price <= 0) return;
          const sizeUsd = o.sizeUsd ? Number(o.sizeUsd) / 1e6 : (o.sizeAmount ? (Number(o.sizeAmount) / 10 ** decimals) * price : 0);
          const tp = o.takeProfitPrice ? priceToNumberLocal(o.takeProfitPrice) : 0;
          const sl = o.stopLossPrice ? priceToNumberLocal(o.stopLossPrice) : 0;
          items.push({ market: sym, side, kind: 'LIMIT', price, size: sizeUsd, orderId, tp: tp > 0 ? tp : undefined, sl: sl > 0 ? sl : undefined });
        });
        (slot.order.takeProfitOrders ?? []).forEach((o, orderId) => {
          const price = priceToNumberLocal(o.triggerPrice);
          if (price <= 0) return;
          const sizeUsd = o.sizeUsd ? Number(o.sizeUsd) / 1e6 : (o.sizeAmount ? (Number(o.sizeAmount) / 10 ** decimals) * price : 0);
          items.push({ market: sym, side, kind: 'TP', price, size: sizeUsd, orderId });
        });
        (slot.order.stopLossOrders ?? []).forEach((o, orderId) => {
          const price = priceToNumberLocal(o.triggerPrice);
          if (price <= 0) return;
          const sizeUsd = o.sizeUsd ? Number(o.sizeUsd) / 1e6 : (o.sizeAmount ? (Number(o.sizeAmount) / 10 ** decimals) * price : 0);
          items.push({ market: sym, side, kind: 'SL', price, size: sizeUsd, orderId });
        });
      }
    }

    if (items.length === 0) {
      lastListedOrders = [];
      return {
        success: true,
        message: renderCard({
          status: 'Orders',
          tone: 'info',
          subtitle: c.muted('no open orders'),
          columns: 1,
          rows: [{ label: '', value: c.muted('Place one with: limit SOL long 80 50 2 set tp 100 sl 70') }],
        }),
      };
    }

    items.sort((a, b) => a.market.localeCompare(b.market) || a.kind.localeCompare(b.kind) || a.orderId - b.orderId);
    // Cache the GLOBAL-display order so `cancel <N>` resolves N to the right item.
    lastListedOrders = items.map((o) => ({ market: o.market, side: o.side, kind: o.kind, price: o.price, size: o.size, orderId: o.orderId }));

    const rows = items.map((o, displayIdx) => {
      const sideColor = o.side === 'long' ? c.long : c.short;
      const kindColor = o.kind === 'LIMIT' ? c.cyan : o.kind === 'TP' ? c.long : c.short;
      const meta = [
        `${c.muted('size')} ${c.primary(formatUsd(o.size))}`,
        ...(o.tp ? [`${c.muted('tp')} ${c.long(`$${o.tp.toFixed(4)}`)}`] : []),
        ...(o.sl ? [`${c.muted('sl')} ${c.short(`$${o.sl.toFixed(4)}`)}`] : []),
      ].join('  ');
      return {
        label: `${c.cyan.bold(String(displayIdx).padStart(2))}  ${o.market}`,
        value: `${kindColor.bold(o.kind.padEnd(5))} ${sideColor.bold(o.side.toUpperCase().padEnd(5))} ${c.muted('@')} ${c.primary(`$${o.price.toFixed(4)}`)}  ${meta}`,
      };
    });

    return {
      success: true,
      message: renderCard({
        status: 'Orders',
        tone: 'info',
        subtitle: `${DIAMOND}  ${c.muted(`${items.length} open`)} ${DOT} ${c.muted('cancel <N> · cancel all')}`,
        columns: 1,
        rows,
      }),
      data: { orders: items },
    };
  },
};

// ─── Cancel by index ────────────────────────────────────────────────────────

/**
 * `cancel <N>` / `cancel all` — removes orders from the basket using the
 * indices shown by the most recent `orders` listing. No need to re-type
 * market / side / orderId. Bundles multiple cancels into a single ER tx.
 */
export const magicCancel: ToolDefinition = {
  name: 'magicCancel',
  description: 'Cancel an order by display index (from `orders`). Use `cancel all` to clear every open order.',
  parameters: z.object({
    target: z.union([z.string(), z.number()]).optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const target = params.target;
    if (target === undefined) {
      return {
        success: false,
        message: 'Run `orders` first, then `cancel <N>` (where N is the index shown), or `cancel all`.',
      };
    }
    if (lastListedOrders.length === 0) {
      return { success: false, message: 'No cached order list. Run `orders` first to see indices.' };
    }

    // Resolve target → indices into lastListedOrders
    let indices: number[];
    const tStr = String(target).toLowerCase().trim();
    if (tStr === 'all' || tStr === '*') {
      indices = lastListedOrders.map((_, i) => i);
    } else if (/^\d+$/.test(tStr)) {
      const n = parseInt(tStr, 10);
      if (n < 0 || n >= lastListedOrders.length) {
        return {
          success: false,
          message: `Index ${n} out of range — last \`orders\` showed ${lastListedOrders.length} items (0..${lastListedOrders.length - 1}).`,
        };
      }
      indices = [n];
    } else if (/^\d+\s*(?:\.\.|-|to|,)\s*\d+$/i.test(tStr)) {
      // Range: `0..4`, `0-4`, `0 to 4`, `0,4`
      const [a, b] = tStr.split(/\.\.|-|to|,/i).map((s) => parseInt(s.trim(), 10));
      const lo = Math.min(a, b), hi = Math.max(a, b);
      indices = [];
      for (let i = lo; i <= hi && i < lastListedOrders.length; i++) indices.push(i);
    } else {
      return {
        success: false,
        message: `Couldn't parse \`${target}\`. Use \`cancel <N>\`, \`cancel all\`, or \`cancel 0..4\`.`,
      };
    }

    const client = buildMagicClient(context);
    const results: { idx: number; ok: boolean; reason?: string; sig?: string }[] = [];
    for (const i of indices) {
      const o = lastListedOrders[i];
      try {
        if (o.kind === 'LIMIT') {
          const r = await client.cancelLimit(o.market, o.side as TradeSide, o.orderId);
          results.push({ idx: i, ok: true, sig: r.txSignature });
        } else {
          const r = await client.cancelTrigger(o.market, o.orderId, o.kind === 'SL');
          results.push({ idx: i, ok: true, sig: r.txSignature });
        }
      } catch (err) {
        results.push({ idx: i, ok: false, reason: getErrorMessage(err) });
      }
    }

    const ok = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    const rows = results.map((r) => {
      const o = lastListedOrders[r.idx];
      const status = r.ok ? c.long('✔ cancelled') : c.short(`✖ ${r.reason ?? 'failed'}`);
      const desc = `${o.kind.padEnd(5)} ${o.side.toUpperCase().padEnd(5)} ${o.market}  @ $${o.price.toFixed(4)}`;
      return { label: `${c.cyan.bold(String(r.idx).padStart(2))}  ${desc}`, value: status };
    });
    // Invalidate cache so the next cancel needs a fresh `orders` (indices shifted).
    lastListedOrders = [];

    return {
      success: failed.length === 0,
      message: renderCard({
        status: failed.length === 0 ? 'Orders Cancelled' : 'Cancel Partial',
        tone: failed.length === 0 ? 'close' : 'warn',
        subtitle: `${DIAMOND}  ${c.muted(`${ok}/${results.length} cancelled${failed.length ? ` · ${failed.length} failed` : ''}`)}`,
        columns: 1,
        rows,
      }),
      data: { results },
    };
  },
};


export const magicCancelLimit: ToolDefinition = {
  name: 'magicCancelLimit',
  description: 'Cancel a limit order. args: market, side, orderId.',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    orderId: z.number().int().nonnegative(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const r = await client.cancelLimit(params.market as string, params.side as TradeSide, params.orderId as number);
    const sym = String(params.market).toUpperCase();
    const sideStr = String(params.side).toUpperCase();
    const sideColor = params.side === 'long' ? c.long : c.short;
    return {
      success: true,
      message: renderCard({
        status: 'Limit Cancelled',
        tone: 'warn',
        subtitle: `${c.primary.bold(sym)}  ${sideColor.bold(sideStr)}  ${c.muted(`#${params.orderId}`)}`,
        columns: 1,
        rows: [
          { label: 'Order #', value: c.primary(String(params.orderId)) },
        ],
        url: solscanTx(r.txSignature, client.network),
      }),
      txSignature: r.txSignature,
    };
  },
};

export const magicCancelTrigger: ToolDefinition = {
  name: 'magicCancelTrigger',
  description: 'Cancel a TP or SL trigger order. args: market, isStopLoss, orderId? (auto-resolved from basket if omitted).',
  parameters: z.object({
    market: z.string(),
    // Optional — when omitted, we read the basket and find the first matching trigger.
    orderId: z.number().int().nonnegative().optional(),
    isStopLoss: z.boolean(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const market = String(params.market).toUpperCase();
    let orderId = params.orderId as number | undefined;

    // Auto-resolve orderId by reading the basket. Picks the first non-empty
    // matching (TP or SL) slot for this market across both sides.
    if (orderId === undefined) {
      const basket = (await client.fetchBasket()) as
        | { orders?: Array<{
            market: PublicKey;
            order: {
              stopLossOrders?: Array<{ triggerPrice?: { price: BN; exponent: number }; sizeAmount?: BN }>;
              takeProfitOrders?: Array<{ triggerPrice?: { price: BN; exponent: number }; sizeAmount?: BN }>;
            };
          }> }
        | null;
      const slots = basket?.orders ?? [];
      let found: number | undefined;
      for (const slot of slots) {
        const cfg = client.poolConfig.markets.find((m) => m.marketAccount.equals(slot.market));
        if (!cfg) continue;
        const target = client.poolConfig.custodies.find((cu) => cu.custodyAccount.equals(cfg.targetCustody));
        if (target?.symbol !== market) continue;
        const arr = (params.isStopLoss as boolean) ? slot.order.stopLossOrders : slot.order.takeProfitOrders;
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const o = arr[i];
          const sz = o.sizeAmount;
          const isEmpty = !sz || (typeof sz.isZero === 'function' && sz.isZero());
          if (!isEmpty) { found = i; break; }
        }
        if (found !== undefined) break;
      }
      if (found === undefined) {
        const label = (params.isStopLoss as boolean) ? 'stop-loss' : 'take-profit';
        return { success: false, message: `No active ${label} trigger on ${market} to cancel.` };
      }
      orderId = found;
    }

    const r = await client.cancelTrigger(market, orderId, params.isStopLoss as boolean);
    const label = params.isStopLoss ? 'Stop Loss' : 'Take Profit';
    return {
      success: true,
      message: renderCard({
        status: `${label} Cancelled`,
        tone: 'warn',
        subtitle: `${c.primary.bold(market)}  ${c.muted(`#${orderId}`)}`,
        columns: 1,
        rows: [
          { label: 'Trigger', value: c.primary(label) },
          { label: 'Order #', value: c.primary(String(orderId)) },
        ],
        url: solscanTx(r.txSignature, client.network),
      }),
      txSignature: r.txSignature,
    };
  },
};

export const magicLiquidate: ToolDefinition = {
  name: 'magicLiquidate',
  description: 'Liquidate an underwater position. args: positionOwner (pubkey), market, side.',
  parameters: z.object({
    positionOwner: z.string(),
    market: z.string(),
    side: z.enum(['long', 'short']),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const r = await client.liquidatePosition(
      new PublicKey(params.positionOwner as string),
      params.market as string,
      params.side as TradeSide,
    );
    const sym = String(params.market).toUpperCase();
    const sideStr = String(params.side).toUpperCase();
    const sideColor = params.side === 'long' ? c.long : c.short;
    const owner = String(params.positionOwner);
    return {
      success: true,
      message: renderCard({
        status: 'Liquidation Sent',
        tone: 'warn',
        subtitle: `${c.primary.bold(sym)}  ${sideColor.bold(sideStr)}`,
        columns: 1,
        rows: [
          { label: 'Owner',  value: c.primary(`${owner.slice(0, 8)}…${owner.slice(-4)}`) },
          { label: 'Market', value: c.primary(sym) },
          { label: 'Side',   value: sideColor.bold(sideStr) },
        ],
        url: solscanTx(r.txSignature, client.network),
      }),
      txSignature: r.txSignature,
    };
  },
};

export const magicTriggerOrder: ToolDefinition = {
  name: 'magicTriggerOrder',
  description: 'Place TP or SL on a position. args: market, side?, price, isStopLoss, sizeUsd?',
  parameters: z.object({
    market: z.string(),
    // Side optional — auto-detected from open positions if omitted.
    side: z.enum(['long', 'short']).optional(),
    price: z.number().positive(),
    isStopLoss: z.boolean(),
    sizeUsd: z.number().positive().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const market = String(params.market).toUpperCase();
    let side = params.side as TradeSide | undefined;
    if (!side) {
      const positions = await client.getPositions();
      const matches = positions.filter((p) => p.market.toUpperCase() === market);
      if (matches.length === 0) {
        return { success: false, message: `No open position on ${market} — specify a side: ${params.isStopLoss ? 'sl' : 'tp'} ${market} long ${params.price} or ${params.isStopLoss ? 'sl' : 'tp'} ${market} short ${params.price}` };
      }
      if (matches.length > 1) {
        return { success: false, message: `Both long AND short open on ${market} — specify which: ${params.isStopLoss ? 'sl' : 'tp'} ${market} long ${params.price} or ${params.isStopLoss ? 'sl' : 'tp'} ${market} short ${params.price}` };
      }
      side = String(matches[0].side).toLowerCase() as TradeSide;
    }
    const r = await client.placeTrigger(
      market,
      side,
      params.price as number,
      params.isStopLoss as boolean,
      params.sizeUsd as number | undefined,
    );
    const label = params.isStopLoss ? 'Stop Loss' : 'Take Profit';
    const sideStr = String(side);
    const sideColor = sideStr === 'long' ? c.long : c.short;
    return {
      success: true,
      message: renderCard({
        status: `${label} Set`,
        tone: params.isStopLoss ? 'warn' : 'open',
        subtitle: `${c.primary.bold(market)}  ${sideColor.bold(sideStr.toUpperCase())}`,
        columns: 1,
        rows: [
          { label: 'Trigger', value: c.primary(formatPrice(params.price as number)) },
          { label: 'Size at trigger', value: params.sizeUsd
            ? c.primary(formatUsd(params.sizeUsd as number))
            : c.muted('full position') },
        ],
        url: solscanTx(r.txSignature, client.network),
      }),
      txSignature: r.txSignature,
    };
  },
};

/**
 * Attach BOTH TP and SL to an existing position in one command. Each trigger
 * is its own ER tx (the program doesn't have a combined ix), but they're
 * issued back-to-back with rate-limit-aware spacing.
 */
export const magicSetTriggers: ToolDefinition = {
  name: 'magicSetTriggers',
  description: 'Attach take-profit and/or stop-loss to an open position in one command.',
  parameters: z.object({
    market: z.string(),
    side: z.enum(['long', 'short']),
    tp: z.number().positive().optional(),
    sl: z.number().positive().optional(),
  }),
  async execute(params, context): Promise<ToolResult> {
    if (params.tp === undefined && params.sl === undefined) {
      return {
        success: false,
        message: 'Specify at least one of `tp <price>` or `sl <price>`. e.g. `set SOL long tp 100 sl 70`',
      };
    }
    const client = buildMagicClient(context);
    const market = params.market as string;
    const side = params.side as TradeSide;
    const sigs: { kind: 'TP' | 'SL'; price: number; sig: string }[] = [];
    const errs: { kind: 'TP' | 'SL'; price: number; reason: string }[] = [];

    if (params.tp !== undefined) {
      try {
        const r = await client.placeTrigger(market, side, params.tp as number, false);
        sigs.push({ kind: 'TP', price: params.tp as number, sig: r.txSignature });
      } catch (err) {
        errs.push({ kind: 'TP', price: params.tp as number, reason: getErrorMessage(err) });
      }
    }
    if (params.sl !== undefined) {
      try {
        const r = await client.placeTrigger(market, side, params.sl as number, true);
        sigs.push({ kind: 'SL', price: params.sl as number, sig: r.txSignature });
      } catch (err) {
        errs.push({ kind: 'SL', price: params.sl as number, reason: getErrorMessage(err) });
      }
    }

    const sym = market.toUpperCase();
    const sideStr = String(side).toUpperCase();
    const sideColor = side === 'long' ? c.long : c.short;
    const subtitle = `${c.primary.bold(sym)}  ${sideColor.bold(sideStr)}`;
    const rows: Array<{ label: string; value: string }> = [];
    // Show the price for each trigger first (kept tight & uniform). Tx URLs
    // go in a footer-style row when there's exactly one — otherwise we
    // collapse to a multi-line "links" block so the card stays readable
    // when both TP and SL fire and produce separate signatures.
    for (const s of sigs) {
      const color = s.kind === 'TP' ? c.long : c.short;
      rows.push({
        label: color.bold(s.kind),
        value: c.primary(`$${s.price.toFixed(4)}`),
      });
    }
    for (const e of errs) {
      const color = e.kind === 'TP' ? c.long : c.short;
      rows.push({
        label: color.bold(e.kind),
        value: `${c.primary(`$${e.price.toFixed(4)}`)}  ${c.short('✖ ' + e.reason)}`,
      });
    }
    if (sigs.length > 0) {
      // Add a divider blank row, then a link row per signature (sentinel-safe).
      for (const s of sigs) {
        const color = s.kind === 'TP' ? c.long : c.short;
        rows.push({ label: color('  ↳'), value: c.muted(solscanTx(s.sig, client.network)) });
      }
    }

    return {
      success: errs.length === 0,
      message: renderCard({
        status: errs.length === 0 ? 'Triggers Set' : 'Triggers Partial',
        tone: errs.length === 0 ? 'open' : 'warn',
        subtitle,
        columns: 1,
        rows,
      }),
      data: { sigs, errs },
    };
  },
};

/**
 * Drain pendingCredits → deposits on the basket. Run this if `magic verify`
 * shows pendingCredits > 0 — those credits don't count as fully usable until
 * they're settled into the deposit pool.
 */
export const magicSettle: ToolDefinition = {
  name: 'magicSettle',
  description: 'Settle pending credits/debits in the basket. args: symbol? (default: settle every custody with pending state).',
  parameters: z.object({ symbol: z.string().optional() }),
  async execute(params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const symbol = (params.symbol as string | undefined)?.toUpperCase();
    if (symbol) {
      const sig = await client.settleCustody(symbol);
      return {
        success: true,
        message: renderCard({
          status: 'Settled',
          tone: 'close',
          subtitle: `${c.primary.bold(symbol)}`,
          columns: 1,
          rows: [
            { label: 'Symbol', value: c.primary(symbol) },
          ],
          url: solscanTx(sig, client.network),
        }),
        txSignature: sig,
      };
    }
    const results = await client.settleAll();
    if (results.length === 0) {
      return { success: true, message: c.muted('  no pending credits/debits — nothing to settle') };
    }
    const okCount = results.filter((r) => !!r.sig).length;
    const failCount = results.length - okCount;
    const rows: Array<{ label: string; value: string }> = [];
    for (const r of results) {
      if (r.sig) {
        rows.push({ label: r.symbol, value: c.muted(solscanTx(r.sig, client.network)) });
      } else {
        rows.push({ label: c.short.bold(r.symbol), value: c.short(`✖ ${r.err}`) });
      }
    }
    return {
      success: failCount === 0,
      message: renderCard({
        status: failCount === 0 ? 'Settle Complete' : 'Settle Partial',
        tone: failCount === 0 ? 'close' : 'warn',
        subtitle: `${DIAMOND}  ${c.muted(`${okCount}/${results.length} settled${failCount ? ` · ${failCount} failed` : ''}`)}`,
        columns: 1,
        rows,
      }),
      data: { results },
    };
  },
};

export const magicHistory: ToolDefinition = {
  name: 'magicHistory',
  description: 'Show recent magic-mode trade history (local journal).',
  parameters: z.object({ limit: z.number().int().positive().optional() }),
  async execute(params, context): Promise<ToolResult> {
    const kp = context.walletManager.getKeypair();
    const wallet = kp?.publicKey.toBase58();
    const limit = (params.limit as number | undefined) ?? 20;
    const entries = readMagicHistory(limit, wallet);
    if (entries.length === 0) {
      return { success: true, message: chalk.dim('  no magic trades recorded yet') };
    }
    // ANSI-safe column widths. Naive `padEnd` adds raw spaces but doesn't
    // account for the visible width of styled cells (sd/sym are colored), so
    // a long symbol pushed all later columns out of alignment. Fix it by
    // computing visible width once and padding each column to the widest
    // cell observed across the rendered set.
    const TIME_W = 22;
    const TYPE_W = 16;
    const symW = entries.reduce((m, e) => Math.max(m, (e.market ?? '').length), 4);
    const sdW = 6;
    const lines = ['', chalk.cyan('  📜 Magic History'), chalk.dim('  ─────────────────────────────────────')];
    for (const e of entries) {
      const t = new Date(e.ts).toLocaleString();
      const symRaw = e.market ?? '';
      const sym = chalk.bold(symRaw.padEnd(symW));
      const sdRaw = e.side ?? '';
      const sdColored = e.side === 'short' ? chalk.red(sdRaw) : e.side === 'long' ? chalk.green(sdRaw) : sdRaw;
      const sd = sdColored + ' '.repeat(Math.max(sdW - sdRaw.length, 0));
      const detail =
        e.collateralUsd !== undefined
          ? `$${e.collateralUsd}${e.leverage ? ` ${e.leverage}x` : ''}`
          : e.sizeUsd !== undefined
            ? `$${e.sizeUsd}`
            : e.triggerPriceUsd !== undefined
              ? `@ $${e.triggerPriceUsd}`
              : '';
      const detailW = 16;
      const detailPadded = detail + ' '.repeat(Math.max(detailW - detail.length, 0));
      const sigShort = isRealSignature(e.txSignature)
        ? `${e.txSignature.slice(0, 8)}…`
        : '(sentinel)';
      lines.push(`  ${chalk.dim(t.padEnd(TIME_W))}${e.type.padEnd(TYPE_W)}${sym} ${sd} ${detailPadded}  ${chalk.dim(sigShort)}`);
    }
    lines.push('');
    return { success: true, message: lines.join('\n'), data: { entries } };
  },
};

export const magicDashboard: ToolDefinition = {
  name: 'magicDashboard',
  description: 'At-a-glance: vault, positions, ER health, recent trades.',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const er = startErHealthMonitor(client['erEndpoint'] ?? 'https://flashtrade.magicblock.app/');
    void er; // ensure it's running
    const [balances, portfolio] = await Promise.all([
      client.getAvailableBalances(),
      client.getPortfolio(),
    ]);
    const recent = readMagicHistory(5, context.walletManager.getKeypair()?.publicKey.toBase58());
    const health = getErHealthMonitor()?.snapshot();
    const sep = chalk.dim('  ─────────────────────────────────────');
    const lines: string[] = [];
    lines.push('', chalk.cyan('  ⚡ Magic Dashboard'), sep);

    // Vault summary
    let stableUsd = 0;
    for (const [sym, b] of balances) {
      if (client.poolConfig.tokens.find((t) => t.symbol === sym)?.isStable) stableUsd += b.available;
    }
    lines.push(`  ${chalk.dim('Vault')}            available stable ${chalk.bold(formatUsd(stableUsd))}`);
    lines.push(`  ${chalk.dim('Wallet')}           ${chalk.dim(client.walletAddress.slice(0, 8) + '…')}`);

    // Positions summary
    lines.push('');
    lines.push(`  ${chalk.dim('Positions')}        ${portfolio.positions.length}`);
    for (const p of portfolio.positions) {
      const pnlColor = p.unrealizedPnl >= 0 ? chalk.green : chalk.red;
      lines.push(
        `    ${chalk.bold(p.market.padEnd(8))} ${p.side === 'short' ? chalk.red(p.side.padEnd(5)) : chalk.green(p.side.padEnd(5))} ${p.leverage.toFixed(1)}x  size ${formatUsd(p.sizeUsd)}  pnl ${pnlColor(formatUsd(p.unrealizedPnl))}`,
      );
    }

    // ER health
    lines.push('');
    if (health) {
      const dot = health.healthy ? chalk.green('●') : chalk.red('●');
      lines.push(`  ${chalk.dim('ER status')}        ${dot} ${health.healthy ? 'healthy' : 'degraded'}  ${chalk.dim(`${health.lastRttMs}ms`)}${health.consecutiveFailures > 0 ? chalk.red(`  ${health.consecutiveFailures} consecutive failures`) : ''}`);
    } else {
      lines.push(`  ${chalk.dim('ER status')}        ${chalk.dim('probe not started yet')}`);
    }

    // Recent trades
    if (recent.length > 0) {
      lines.push('');
      lines.push(`  ${chalk.dim('Recent')}`);
      for (const e of recent) {
        const t = new Date(e.ts).toLocaleTimeString();
        lines.push(`    ${chalk.dim(t.padEnd(10))} ${e.type.padEnd(14)} ${e.market ?? ''}`);
      }
    }
    lines.push('');
    return { success: true, message: lines.join('\n'), data: { stableUsd, positions: portfolio.positions, health } };
  },
};

export const magicErHealth: ToolDefinition = {
  name: 'magicErHealth',
  description: 'Show ER router health (latency, last error, consecutive failures).',
  async execute(_params, context): Promise<ToolResult> {
    const client = buildMagicClient(context);
    const mon = startErHealthMonitor(client['erEndpoint'] ?? 'https://flashtrade.magicblock.app/');
    if (mon.snapshot().lastCheckAt === 0) await new Promise((r) => setTimeout(r, 1500));
    const s = mon.snapshot();

    const dot = s.healthy ? c.long('●') : c.short('●');
    const statusLabel = s.healthy ? c.long('healthy') : c.short('degraded');
    const rttColor = s.lastRttMs < 300 ? c.long : s.lastRttMs < 1000 ? c.warn : c.short;
    const endpoint = s.endpoint.replace(/^https?:\/\//, '').replace(/\/$/, '');
    const lastCheck = s.lastCheckAt
      ? new Date(s.lastCheckAt).toLocaleTimeString()
      : c.muted('pending');

    const rows: Array<{ label: string; value: string }> = [
      { label: 'Status',     value: `${dot} ${statusLabel}` },
      { label: 'Endpoint',   value: c.primary(endpoint) },
      { label: 'RTT',        value: `${rttColor(`${s.lastRttMs}ms`)}` },
      { label: 'Last block', value: c.primary(String(s.lastBlockHeight)) },
      { label: 'Last check', value: c.muted(lastCheck) },
    ];
    if (s.lastErr) rows.push({ label: 'Last error', value: c.short(s.lastErr) });
    if (s.consecutiveFailures > 0) {
      rows.push({ label: 'Failures', value: `${c.short(String(s.consecutiveFailures))} ${c.muted('consecutive')}` });
    }

    return {
      success: true,
      message: renderCard({
        status: 'ER Health',
        tone: s.healthy ? 'info' : 'error',
        subtitle: `${DIAMOND}  ${c.muted('MagicBlock router')}`,
        columns: 1,
        rows,
      }),
      data: { ...s } as Record<string, unknown>,
    };
  },
};

export const magicAlerts: ToolDefinition = {
  name: 'magicAlerts',
  description: 'Toggle Telegram/Discord liq-risk alerts. args: action (on|off|status).',
  parameters: z.object({ action: z.enum(['on', 'off', 'status']) }),
  async execute(params, context): Promise<ToolResult> {
    const action = params.action as 'on' | 'off' | 'status';
    if (action === 'status') {
      const mon = getMagicAlerts();
      if (!mon) return { success: true, message: chalk.dim('  alerts: off') };
      const snap = mon.snapshot();
      const lines = ['', chalk.cyan('  📡 Magic Alerts'), chalk.dim('  ─────────────────────────────────────')];
      lines.push(`  Outbound: ${mon.hasOutbound() ? chalk.green('configured') : chalk.yellow('NO webhooks set')}`);
      lines.push(`  Tracked positions: ${snap.length}`);
      for (const s of snap) {
        const lvl = s.level === 'CRITICAL' ? chalk.red(s.level) : s.level === 'WARNING' ? chalk.yellow(s.level) : chalk.green(s.level);
        lines.push(`    ${chalk.bold(s.key.padEnd(14))} ${lvl}  distance=${(s.lastDistance * 100).toFixed(1)}%`);
      }
      lines.push('');
      return { success: true, message: lines.join('\n') };
    }
    if (action === 'off') {
      stopMagicAlerts();
      return { success: true, message: chalk.dim('  alerts stopped') };
    }
    // action === 'on'
    const client = buildMagicClient(context);
    const mon = startMagicAlerts(client);
    if (!mon.hasOutbound()) {
      return {
        success: true,
        message:
          chalk.yellow('  alerts started, but no webhooks are configured.\n') +
          chalk.dim('  Set MAGIC_ALERTS_TG_BOT_TOKEN + MAGIC_ALERTS_TG_CHAT_ID,\n  and/or MAGIC_ALERTS_DISCORD_WEBHOOK in your .env.'),
      };
    }
    return { success: true, message: chalk.green('  alerts started — webhooks configured. Will fire on WARNING / CRITICAL liq distance.') };
  },
};

/**
 * `magic doctor` — comprehensive health probe. Each check runs independently,
 * captures its latency, and reports per-check OK / WARN / FAIL with a remediation
 * hint. Designed so an npm-installed user can paste the output into a bug
 * report and get a definitive answer.
 *
 * Probes:
 *   1. PoolConfig load
 *   2. RPC manager health
 *   3. ER router health (getBlockHeight)
 *   4. Pyth Hermes reachability
 *   5. Wallet integrity
 *   6. SDK + IDL version sanity
 *   7. Audit log writable
 *   8. Disk: log + history + audit dirs
 *   9. Kill switch state
 *  10. Read-cache hit rate (if active)
 */
export const magicDoctor: ToolDefinition = {
  name: 'magicDoctor',
  description: 'Run a full health probe across RPC, ER, oracle, wallet, SDK, disk.',
  async execute(_params, context): Promise<ToolResult> {
    interface Probe { name: string; status: 'OK' | 'WARN' | 'FAIL'; ms: number; detail: string; hint?: string; }
    const probes: Probe[] = [];
    const time = async <T,>(name: string, fn: () => Promise<T>): Promise<{ ok: T | null; err: Error | null; ms: number }> => {
      const t0 = Date.now();
      try {
        const ok = await fn();
        return { ok, err: null, ms: Date.now() - t0 };
      } catch (err) {
        return { ok: null, err: err instanceof Error ? err : new Error(String(err)) , ms: Date.now() - t0 };
      }
    };

    // 1. PoolConfig
    {
      const r = await time('poolconfig', async () => {
        const { getPoolConfig } = await import('../utils/pool-cache.js');
        const cluster = (context.config.network === 'devnet' ? 'devnet' : 'mainnet-beta');
        const pc = getPoolConfig(context.config.poolName, cluster);
        return { custodies: pc.custodies.length, markets: pc.markets.length };
      });
      if (r.err) probes.push({ name: 'poolconfig', status: 'FAIL', ms: r.ms, detail: getErrorMessage(r.err), hint: 'Check MAGIC_NETWORK + MAGIC_POOL_NAME match a published pool.' });
      else probes.push({ name: 'poolconfig', status: 'OK', ms: r.ms, detail: `${r.ok!.custodies} custodies · ${r.ok!.markets} markets` });
    }

    // 2. RPC manager
    {
      const r = await time('rpc', async () => {
        const { getRpcManager } = await import('../network/rpc-manager.js');
        const mgr = getRpcManager();
        if (!mgr) throw new Error('RpcManager not initialised');
        const active = mgr.activeEndpoint;
        const slot = await mgr.connection.getSlot('confirmed');
        return { url: active.url, label: active.label, slot };
      });
      if (r.err) probes.push({ name: 'rpc', status: 'FAIL', ms: r.ms, detail: getErrorMessage(r.err), hint: 'Try `rpc list` then `rpc test`. Set a paid RPC via `rpc set <url>`.' });
      else {
        const isPublic = /api\.(mainnet-beta|devnet)\.solana\.com/i.test(r.ok!.url);
        const status: 'OK' | 'WARN' = isPublic || r.ms > 1000 ? 'WARN' : 'OK';
        const hint = isPublic
          ? 'Public RPC = aggressive rate limits + slow polls → "block height exceeded" on deposit/withdraw. Get a free Helius/QuickNode/Triton key and run `rpc set <https://...>`.'
          : r.ms > 1000 ? 'RPC is sluggish — consider switching with `rpc set <url>` or `rpc add` a backup.' : undefined;
        probes.push({ name: 'rpc', status, ms: r.ms, detail: `${r.ok!.label} · slot ${r.ok!.slot}`, hint });
      }
    }

    // 3. ER router
    {
      const r = await time('er', async () => {
        const { Connection } = await import('@solana/web3.js');
        const conn = new Connection(context.config.erRpcUrl, 'confirmed');
        const h = await conn.getBlockHeight('confirmed');
        return { url: context.config.erRpcUrl, blockHeight: h };
      });
      if (r.err) probes.push({ name: 'er', status: 'FAIL', ms: r.ms, detail: getErrorMessage(r.err), hint: 'ER router unreachable. Check MAGIC_RPC_URL and your network connection.' });
      else probes.push({ name: 'er', status: r.ms > 800 ? 'WARN' : 'OK', ms: r.ms, detail: `block ${r.ok!.blockHeight}` });
    }

    // 4. Pyth Hermes
    {
      const r = await time('pyth', async () => {
        const res = await fetch('https://hermes.pyth.network/v2/price_feeds?asset_type=crypto', {
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const feeds = await res.json() as unknown[];
        return { count: Array.isArray(feeds) ? feeds.length : 0 };
      });
      if (r.err) probes.push({ name: 'pyth', status: 'WARN', ms: r.ms, detail: getErrorMessage(r.err), hint: 'Pyth Hermes unreachable. Trades work, but 24h-change + market-status checks degrade.' });
      else probes.push({ name: 'pyth', status: 'OK', ms: r.ms, detail: `${r.ok!.count} crypto feeds` });
    }

    // 5. Wallet integrity
    {
      const wm = context.walletManager;
      if (!wm.isConnected) {
        probes.push({ name: 'wallet', status: 'WARN', ms: 0, detail: 'no wallet loaded', hint: 'Run `magic` (interactive) to import a wallet.' });
      } else {
        const ok = wm.verifyKeypairIntegrity();
        probes.push({ name: 'wallet', status: ok ? 'OK' : 'FAIL', ms: 0, detail: ok ? `${wm.address?.slice(0, 4)}…${wm.address?.slice(-4)}` : 'keypair zeroed', hint: ok ? undefined : 'Keypair appears corrupted. Re-load via `wallet use <name>`.' });
      }
    }

    // 6. SDK / IDL
    {
      const r = await time('sdk', async () => {
        const idl = await import('@flash_trade/magic-trade-client/dist/idl/magic_trade.json', { with: { type: 'json' } });
        const pkg = await import('@flash_trade/magic-trade-client/package.json', { with: { type: 'json' } });
        return { errors: ((idl.default as { errors?: unknown[] }).errors ?? []).length, version: (pkg.default as { version?: string }).version };
      });
      if (r.err) probes.push({ name: 'sdk', status: 'FAIL', ms: r.ms, detail: getErrorMessage(r.err), hint: '`npm install` may be incomplete. Re-run install.' });
      else probes.push({ name: 'sdk', status: 'OK', ms: r.ms, detail: `magic-trade-client v${r.ok!.version} · ${r.ok!.errors} IDL errors mapped` });
    }

    // 7. Audit log
    {
      const r = await time('audit-log', async () => {
        const { homedir } = await import('os');
        const { existsSync, accessSync, constants } = await import('fs');
        const { join } = await import('path');
        const path = join(homedir(), '.magic', 'signing-audit.log');
        if (!existsSync(path)) return { exists: false, writable: true, path };
        accessSync(path, constants.W_OK);
        return { exists: true, writable: true, path };
      });
      if (r.err) probes.push({ name: 'audit-log', status: 'FAIL', ms: r.ms, detail: getErrorMessage(r.err), hint: 'Audit log not writable. Check ~/.magic/ permissions (chmod 700).' });
      else probes.push({ name: 'audit-log', status: 'OK', ms: r.ms, detail: r.ok!.exists ? r.ok!.path : `${r.ok!.path} (will be created on first sign)` });
    }

    // 8. Kill switch
    {
      const { killSwitchState } = await import('../security/kill-switch.js');
      const state = killSwitchState();
      if (state.active) {
        probes.push({ name: 'kill-switch', status: 'WARN', ms: 0, detail: `ACTIVE${state.reason ? ` — ${state.reason}` : ''}`, hint: 'Run `resume` to re-enable signing.' });
      } else {
        probes.push({ name: 'kill-switch', status: 'OK', ms: 0, detail: 'inactive (signing enabled)' });
      }
    }

    // 9. Read cache (if a client is built)
    try {
      const client = buildMagicClient(context);
      const stats = client.reads.stats();
      const detail = `${stats.size}/${stats.maxEntries} entries · ${stats.hits} hits · ${stats.misses} misses · ${stats.coalesced} coalesced · ${(stats.hitRate * 100).toFixed(0)}% hit rate`;
      probes.push({ name: 'read-cache', status: 'OK', ms: 0, detail });
    } catch {
      probes.push({ name: 'read-cache', status: 'WARN', ms: 0, detail: 'no client built yet (open something first)' });
    }

    // ── Render ──
    const failed = probes.filter((p) => p.status === 'FAIL').length;
    const warned = probes.filter((p) => p.status === 'WARN').length;
    const lines: string[] = [];
    lines.push('');
    lines.push(`  ${c.teal.bold('Doctor')}  ${c.muted('— full system health probe')}`);
    lines.push(c.faint('  ' + '─'.repeat(72)));
    for (const p of probes) {
      const tag = p.status === 'OK' ? c.long('  ✔ ') : p.status === 'WARN' ? c.warn('  ⚠ ') : c.short('  ✖ ');
      const time = p.ms > 0 ? c.faint(`${String(p.ms).padStart(4)}ms`) : c.faint('     ');
      lines.push(`${tag}${time}  ${c.muted(p.name.padEnd(14))}${p.detail}`);
      if (p.hint) lines.push(`              ${c.muted('hint:')} ${c.cyan(p.hint)}`);
    }
    lines.push(c.faint('  ' + '─'.repeat(72)));
    const summary = failed > 0
      ? c.short(`  ${failed} failing`)
      : warned > 0
      ? c.warn(`  ${warned} warning${warned === 1 ? '' : 's'}`)
      : c.long('  all systems nominal');
    lines.push(summary);
    lines.push('');
    return {
      success: failed === 0,
      message: lines.join('\n'),
      data: { probes, failed, warned },
    };
  },
};

/**
 * `magic perf` — per-op latency overview + cache hit rate. Used to validate
 * the "faster than the official UI" promise: shows the user exactly how
 * many ms went into RPC vs SDK vs cache hit on their last few commands.
 */
export const magicPerf: ToolDefinition = {
  name: 'magicPerf',
  description: 'Show read-cache + RPC latency telemetry.',
  async execute(_params, context): Promise<ToolResult> {
    let cacheStats: ReturnType<MagicTradeClient['reads']['stats']> | null = null;
    try {
      const client = buildMagicClient(context);
      cacheStats = client.reads.stats();
    } catch { /* no client yet */ }

    let rpcStats: { active: { url: string; label: string; latencyMs: number; slot: number; lag: number }; total: number } | null = null;
    try {
      const { getRpcManager } = await import('../network/rpc-manager.js');
      const mgr = getRpcManager();
      if (mgr) {
        const active = mgr.activeEndpoint;
        rpcStats = {
          active: {
            url: active.url,
            label: active.label,
            latencyMs: mgr.getEndpointLatency(active.url),
            slot: mgr.getEndpointSlot(active.url),
            lag: mgr.getSlotLag(active.url),
          },
          total: mgr.totalEndpoints,
        };
      }
    } catch { /* fall through */ }

    const lines: string[] = [];
    lines.push('');
    lines.push(`  ${c.teal.bold('Perf')}  ${c.muted('— latency + cache telemetry')}`);
    lines.push(c.faint('  ' + '─'.repeat(60)));

    if (cacheStats) {
      const hitColor = cacheStats.hitRate > 0.5 ? c.long : cacheStats.hitRate > 0.2 ? c.warn : c.muted;
      lines.push(`  ${c.muted('cache')}        ${cacheStats.size}/${cacheStats.maxEntries} entries · TTL ${cacheStats.ttlMs}ms`);
      lines.push(`  ${c.muted('  hits')}       ${c.primary(String(cacheStats.hits))}`);
      lines.push(`  ${c.muted('  misses')}     ${c.primary(String(cacheStats.misses))}`);
      lines.push(`  ${c.muted('  coalesced')}  ${c.primary(String(cacheStats.coalesced))}`);
      lines.push(`  ${c.muted('  hit rate')}   ${hitColor((cacheStats.hitRate * 100).toFixed(1) + '%')}`);
    } else {
      lines.push(`  ${c.muted('cache')}        ${c.faint('not initialised yet — run a read first')}`);
    }
    lines.push('');
    if (rpcStats?.active) {
      const a = rpcStats.active;
      const latStr = a.latencyMs >= 0 ? `${a.latencyMs}ms` : '—';
      const lat = a.latencyMs > 800 ? c.short : a.latencyMs > 300 ? c.warn : a.latencyMs >= 0 ? c.long : c.muted;
      lines.push(`  ${c.muted('rpc')}          ${a.label}  ${lat(latStr)}  ${c.muted('slot')} ${a.slot >= 0 ? a.slot : '—'}${a.lag > 0 ? c.warn(' (-' + a.lag + ' lag)') : ''}`);
      if (rpcStats.total > 1) {
        lines.push(`  ${c.muted('  backups')}    ${rpcStats.total - 1} configured`);
      }
    } else {
      lines.push(`  ${c.muted('rpc')}          ${c.faint('manager not available')}`);
    }
    lines.push('');
    lines.push(`  ${c.muted('Tip: cache hit means a sub-1ms response. Misses are RPC roundtrips.')}`);
    lines.push('');
    return { success: true, message: lines.join('\n'), data: { cache: cacheStats, rpc: rpcStats } };
  },
};

/** Helper used by other magic tools to journal trades. */
export function journalMagicTrade(
  context: ToolContext,
  type: import('../security/magic-history.js').MagicTradeEntry['type'],
  details: Partial<import('../security/magic-history.js').MagicTradeEntry>,
): void {
  const kp = context.walletManager.getKeypair();
  const network = (context.config.network ?? 'mainnet-beta') as 'mainnet-beta' | 'devnet';
  if (!kp || !details.txSignature) return;
  // Reject sentinels — `'already-landed'` / `'expired-but-landed'` are NOT
  // real signatures; writing them as txSignature would taint the journal
  // with `expired-…` entries and produce broken Solscan links if the user
  // ever re-renders history. Sentinels are detected via isRealSignature
  // (sub-43 chars or any of the known sentinel constants).
  if (!isRealSignature(details.txSignature)) return;
  recordMagicTrade({
    ts: new Date().toISOString(),
    type,
    walletAddress: kp.publicKey.toBase58(),
    network,
    txSignature: details.txSignature,
    market: details.market,
    side: details.side,
    collateralUsd: details.collateralUsd,
    sizeUsd: details.sizeUsd,
    leverage: details.leverage,
    triggerPriceUsd: details.triggerPriceUsd,
  });
}

export const magicTools: ToolDefinition[] = [
  magicVault,
  magicSettle,
  magicInspect,
  magicStatus,
  magicDelegation,
  magicPortfolio,
  magicVerify,
  magicPrice,
  magicMarkets,
  magicSetup,
  magicDeposit,
  magicWithdraw,
  magicWithdrawStatus,
  magicWithdrawWatch,
  magicOpen,
  magicClose,
  magicAddCollateral,
  magicRemoveCollateral,
  magicReverse,
  magicPartialClose,
  magicCloseAll,
  magicIncrease,
  magicTriggerOrder,
  magicSetTriggers,
  magicPlaceLimit,
  magicOrders,
  magicCancel,
  magicAccount,
  magicCancelLimit,
  magicCancelTrigger,
  magicLiquidate,
  magicHistory,
  magicDashboard,
  magicErHealth,
  magicAlerts,
  magicFaucet,
  magicDoctor,
  magicPerf,
];
