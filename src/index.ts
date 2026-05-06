#!/usr/bin/env node
/**
 * Flash Magic Terminal — entry point.
 *
 *  1. Parse CLI flags (--help / --version).
 *  2. Load `.env` and build a `MagicConfig`.
 *  3. Open the wallet from disk (no copying — `Keypair.fromSecretKey`
 *     retains the buffer reference).
 *  4. Construct an L1 `Connection` for read-only ops + signing-guard wiring.
 *  5. Hand off to `MagicTerminal` for the interactive REPL.
 */

// Install the SDK noise filter BEFORE any SDK module loads.
import { installConsoleFilter } from './cli/console-filter.js';
installConsoleFilter();

import chalk from 'chalk';
import { createInterface } from 'readline';
import { loadConfig } from './config/index.js';
import { WalletManager } from './wallet/walletManager.js';
import { MagicTerminal } from './cli/terminal.js';
import { c } from './cli/magic-theme.js';
import { initLogger, getLogger, LogLevel } from './utils/logger.js';
import { setupWallet } from './cli/wallet-flows.js';
import { renderHero } from './cli/banner.js';

const VERSION = '0.1.0';

function printHelp(): void {
  process.stdout.write(`${c.teal.bold('flash-magic-terminal')} ${c.muted(`v${VERSION}`)}

  ${c.muted('Sub-second perpetuals on MagicBlock ER. Single-mode CLI.')}

${c.cyan('USAGE')}
  magic                          launch the interactive terminal
  magic --help                   show this help
  magic --version                print version

${c.cyan('ENVIRONMENT')}
  MAGIC_NETWORK                  mainnet-beta (default) | devnet
  MAGIC_POOL_NAME                Pool.0 (mainnet) / Pool.1 (devnet)
  MAGIC_RPC_URL                  ER router URL (default: flashtrade.magicblock.app)
  MAGIC_L1_RPC_URL               L1 RPC for reads + L1 ixs
  MAGIC_PROGRAM_ID               override the FMT program ID (rare)
  MAGIC_WALLET_PATH              keypair JSON path (default: ~/.config/solana/id.json)
  MAGIC_AUTO_CONFIRM             skip Y/N preview before signing (default: true)
  MAGIC_FAST_CONFIRM             ER ixs return on submit (default: true)
  COMPUTE_UNIT_PRICE             microlamports for L1 priority fee (default: 50000)
  MAX_COLLATERAL_PER_TRADE       hard cap, $0 = unlimited
  MAX_POSITION_SIZE              hard cap, $0 = unlimited
  MAX_LEVERAGE                   hard cap, 0 = market default
  MAX_TRADES_PER_MINUTE          rate limit (default: 10)
  MIN_DELAY_BETWEEN_TRADES_MS    min spacing between signs (default: 1000)
  MAGIC_LOG_LEVEL                debug | info | warn | error
  MAGIC_LOG_FORMAT               text | json

${c.cyan('FILES')}
  ~/.magic/magic.log             rotating debug log (10 MB)
  ~/.magic/signing-audit.log     append-only signing audit
  ~/.magic/magic-history.log     trade journal (json lines)

`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }

  initLogger({ level: LogLevel.Info });
  const logger = getLogger();

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    process.stdout.write(`${chalk.red('config error: ')}${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  // Initialise the RPC manager with the primary endpoint + any persisted
  // backups so `rpc list / status / test / set / add / remove` work and the
  // active connection can be swapped at runtime.
  const { loadBackupL1Rpcs } = await import('./config/index.js');
  const { RpcManager, setRpcManager } = await import('./network/rpc-manager.js');
  const allL1Urls = [config.l1RpcUrl, ...loadBackupL1Rpcs().filter((u) => u !== config.l1RpcUrl)];
  const rpcManager = new RpcManager(allL1Urls);
  setRpcManager(rpcManager);

  const walletManager = new WalletManager(rpcManager.connection);
  // Propagate active-endpoint changes to the wallet connection (so SOL balance
  // reads, deposits, etc. start using the new RPC immediately).
  rpcManager.setConnectionChangeCallback((conn) => walletManager.setConnection(conn));

  // Auto-failover: start a background health monitor as soon as we know there
  // is more than one endpoint. Surfaces a one-line notice on the REPL when a
  // switch happens; trades themselves go through the live `connection` getter
  // so they see the new endpoint without further plumbing.
  rpcManager.setFailoverHandler(async (from, to, reason) => {
    // Route through the REPL-safe writer so the banner doesn't corrupt the
    // line the user is typing on. Imported lazily so this entry-point file
    // doesn't pull readline state before MagicTerminal owns it.
    const { replSafeWrite } = await import('./cli/repl-write.js');
    replSafeWrite(`${chalk.yellow('  ⚠ RPC failover')} ${c.muted(`${from.label} → ${to.label}`)} ${c.faint(`(${reason})`)}`);
  });
  rpcManager.startHealthMonitor();

  // Saved-wallets / first-time-setup flow (parity with bolt-terminal).
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const ask = (q: string): Promise<string> =>
    new Promise<string>((resolveAsk) => rl.question(q, (a) => resolveAsk(a)));

  process.stdout.write(renderHero());

  let walletInfo: { address: string; name: string } | null = null;
  try {
    walletInfo = await setupWallet({ ask, walletManager });
  } finally {
    rl.close();
  }

  if (!walletInfo) {
    process.stdout.write(c.muted('  No wallet selected. Goodbye.\n'));
    process.exit(0);
  }

  const terminal = new MagicTerminal(config, walletManager);

  process.on('uncaughtException', (err) => {
    logger.error('fatal', 'uncaughtException', { error: err.message, stack: err.stack });
    process.stdout.write(`${chalk.red('fatal: ')}${err.message}\n`);
    // Best-effort: zero the secret-key buffer before crashing so a core dump
    // or post-mortem doesn't surface live key material.
    try { walletManager.disconnect(); } catch { /* nothing left to do */ }
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    logger.error('fatal', 'unhandledRejection', { error: msg });
  });
  // SIGPIPE: when piped output's reader closes early (e.g. `magic | head`),
  // node would raise EPIPE on the next stdout.write. Ignore it and exit cleanly.
  process.on('SIGPIPE', () => {
    try { walletManager.disconnect(); } catch { /* ignore */ }
    process.exit(0);
  });

  await terminal.start();
  await terminal.shutdown();
  process.exit(0);
}

main().catch((err) => {
  process.stdout.write(`${chalk.red('fatal: ')}${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
