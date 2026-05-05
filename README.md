# Flash Magic Terminal

Sub-second perpetuals trading on [Flash Magic Trade](https://beta.flash.trade) (MagicBlock ER) — a Bloomberg-grade on-chain trading terminal.

```
   ███████╗██╗      █████╗ ███████╗██╗  ██╗
   ██╔════╝██║     ██╔══██╗██╔════╝██║  ██║
   █████╗  ██║     ███████║███████╗███████║
   ██╔══╝  ██║     ██╔══██║╚════██║██╔══██║
   ██║     ███████╗██║  ██║███████║██║  ██║
   ╚═╝     ╚══════╝╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝

   ◆  MAGIC TERMINAL · v0.1
```

## What it is

A polished terminal client for trading Flash V2 perps on Solana via MagicBlock's ephemeral rollups. Trades commit on the ER (sub-second), settle to L1. Supports natural-language commands, atomic reverse, inline TP/SL, smart auto-detection, real-time market monitor with Pyth prices + on-chain OI, and full RPC management.

## Install

```bash
git clone https://github.com/Abdr007/flash-magic-terminal.git
cd flash-magic-terminal
npm install
npm run build
npm install -g .   # make `magic` available globally
```

Then:

```bash
magic
```

Requires Node 22+.

## First-run flow

1. **Wallet picker** — pick a saved wallet, import a keypair file, or create a new one. Keypairs live in `~/.config/solana/<name>.json` with mode 0600. The CLI never copies key material.
2. **Connect** — banner shows network / pool / program / router / wallet.
3. **Trade**.

## Quick start

```
flash › account                       # see Flash Account vs wallet balances
flash › deposit USDC 50               # fund the basket
flash › long SOL 5 2x                 # open SOL long, $5 collateral, 2x leverage
flash › monitor                       # live market table (Pyth + ER)
flash › close sol long                # close it
flash › withdraw USDC 50              # pull back to wallet
```

## Command reference (highlights)

### Trading

| Command | Effect |
|---|---|
| `long SOL 5 2x` / `short BTC 100 3x` | Open by side-first |
| `open SOL long 5 2 tp 100 sl 70` | Open with inline TP+SL (atomic, single tx) |
| `close SOL long` | Market close |
| `close 50% of SOL long` | Partial close by percent |
| `close $20 of SOL long` | Partial close by USD amount |
| `close all` | Market-close every open position |
| `reverse SOL long` | Atomic flip (close + reopen opposite side) |
| `increase SOL long 10` | Grow size by $10 |
| `add SOL long 5` / `remove SOL long 5` | Adjust collateral |

The natural-language interpreter accepts free word order, greetings, fillers, number words, and fuzzy typo correction:

```
yo open a sol long for ten dollars at 2x
buy 2x long sol $100 tp $95 sl $80
solan long 2x 10                          # typo → SOL
```

### Orders

```
limit SOL long 80 50 2 tp 100 sl 70   # limit + TP + SL
tp SOL long 95                         # TP shortcut (auto side-detect)
sl SOL long 80
set SOL long tp 100 sl 70              # both at once
orders                                 # numbered list of open orders/triggers
cancel 0                               # by index
cancel 0..4
cancel all
```

### Vault / account

```
account              # Flash Account vs wallet, side-by-side (V2 mirror)
vault                # per-token available balance
deposit USDC 50
withdraw USDC 25
settle USDC          # drain pendingCredits → deposits
```

### Wallet management

```
wallet                  # show currently loaded wallet
wallet list             # all saved wallets
wallet use <name>       # switch (case-insensitive)
wallet connect <path>   # one-shot keypair file
wallet disconnect
wallet tokens
```

### RPC management

```
rpc                     # active endpoint + latency
rpc list                # all configured endpoints
rpc test                # measure latency of all (parallel)
rpc set <url>           # switch primary (persists to ~/.magic/config.json)
rpc add <url>           # add backup endpoint
rpc remove <url>        # remove backup
```

### Market data

```
monitor                 # live TUI: Pyth prices + 24h change + OI + L/S ratio
markets                 # all tradable markets grouped by category
markets crypto          # filter
price SOL               # spot price + oracle accounts
er                      # ER router health
portfolio               # open positions with PnL / mark / liq
inspect                 # pool, program, custodies, delegation summary
verify                  # CLI ↔ on-chain parity audit
```

## Architecture

```
                  ┌────────────────┐
                  │   user input   │
                  └───────┬────────┘
                          │
                  ┌───────▼─────────┐
                  │  parseCommand   │  ← regex grammar + flexible interpreter
                  │  (natural lang) │     (fuzzy markets, number words, fillers)
                  └───────┬─────────┘
                          │
                  ┌───────▼─────────┐
                  │   ToolEngine    │  ← Zod-validated dispatch
                  └───────┬─────────┘
                          │
        ┌─────────────────┼─────────────────┐
        │                 │                 │
   ┌────▼────┐       ┌────▼─────┐      ┌────▼────┐
   │ wallet  │       │  Magic   │      │  Pyth   │
   │ subcmd  │       │  Client  │      │  prices │
   └─────────┘       └────┬─────┘      │  + 24h  │
                          │            └─────────┘
                ┌─────────┼──────────┐
                │         │          │
            ┌───▼───┐ ┌───▼──┐  ┌────▼────┐
            │  ER   │ │  L1  │  │ Anchor  │
            │ trades│ │ udl  │  │ event   │
            │basket │ │ deps │  │ parser  │
            └───────┘ └──────┘  │ (volume │
                                │ indexer)│
                                └─────────┘
```

Key modules:

- `src/cli/terminal.ts` — REPL, command dispatch, wallet/rpc subcommands
- `src/cli/interpreter.ts` — natural-language parser (1,500-line port from v1, ported tests pass)
- `src/cli/v2-market-monitor.ts` — TUI monitor with Pyth Hermes + ER OI
- `src/client/magic-client.ts` — wraps the Flash Magic SDK; trade hot path with cached oracle, atomic reverse, blockhash warmer
- `src/data/pyth-prices.ts` — Pyth Hermes + Benchmark for live prices and 24h change
- `src/data/volume-indexer.ts` — in-process Anchor event indexer (24h volume aggregation)
- `src/network/rpc-manager.ts` — multi-endpoint RPC manager with persistence
- `src/wallet/walletManager.ts` — keypair loading, idle-timeout disconnect, balance reads
- `src/security/signing-guard.ts` — rate limits + max-trade caps + audit log

## Configuration

Precedence: env vars > `~/.magic/config.json` > defaults.

See `.env.example` for the full list. Common overrides:

```bash
MAGIC_L1_RPC_URL=https://your-helius-or-quicknode-url
MAX_LEVERAGE=20
SESSION_TIMEOUT_MS=0   # disable wallet idle-disconnect entirely
```

The `rpc` subcommands write directly to `~/.magic/config.json`.

## Performance

- Open / close / reverse: ~200-300ms typical
- Pyth fetch: cached registry; live prices in ~100ms after warm-up
- ER market read: one batch call for all 27+ markets

## Testing

```bash
npm test               # 116-case dispatch matrix (parser → schema)
```

Covers free word order, greetings, number words, typo correction, inline TP/SL, partial close, all collateral verbs, plus all uppercase-input variants.

Probe scripts in `scripts/` exercise the live ER for OI, prices, market status.

## Safety

- All trades go through `signing-guard.ts`: max collateral, max leverage, max position size, max trades/minute, min inter-trade delay.
- Trades are submitted with `skipConfirm` for speed; a background watcher fetches the tx and surfaces real on-chain errors (insufficient balance, etc.) within ~2s.
- Keypair handling zeroes secret bytes on disconnect.
- `.env` and `.magic/` are gitignored. Wallet files are mode 0600.

## Production readiness

| Feature | State |
|---|---|
| Trade execution (open/close/reverse/limit/triggers) | ✅ |
| Free word-order natural language parser | ✅ |
| RPC failover (manual) | ✅ via `rpc set / add / remove` |
| Auto RPC failover on health degradation | not yet |
| State reconciliation on startup | not yet |
| Test coverage | parser-side only (116 cases) |
| Documentation | this README |

## License

MIT — see [LICENSE](./LICENSE).

## Acknowledgements

- [Flash Trade](https://flash.trade) — protocol
- [MagicBlock](https://www.magicblock.gg) — ephemeral rollups powering sub-second confirms
- [Pyth Network](https://pyth.network) — price feeds
