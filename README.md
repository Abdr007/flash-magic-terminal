<div align="center">

# ◆ Flash Magic Terminal

#### Sub-second perpetuals trading on Solana — straight from your terminal.

<sub>v0.1 · mainnet-beta</sub>

A Bloomberg-grade trading terminal for **[Flash Magic Trade](https://beta.flash.trade)** running on **MagicBlock's ephemeral rollups**. Trades commit on the ER in **~200 ms**, settle to Solana L1 in the background. Natural-language commands. Atomic reverse. Inline TP/SL. Live Pyth + on-chain OI monitor. All in your terminal.

[![CI](https://github.com/Abdr007/flash-magic-terminal/actions/workflows/ci.yml/badge.svg)](https://github.com/Abdr007/flash-magic-terminal/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-43853d?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Solana](https://img.shields.io/badge/Solana-mainnet--beta-9945FF?style=flat-square&logo=solana&logoColor=white)](https://solana.com)
[![MagicBlock](https://img.shields.io/badge/MagicBlock-ER-FF7A00?style=flat-square)](https://www.magicblock.gg)
[![Pyth](https://img.shields.io/badge/Pyth-Hermes-E6007A?style=flat-square)](https://pyth.network)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](./CONTRIBUTING.md)

[ **Install** ](#install) · [ **Quickstart** ](#quickstart) · [ **Commands** ](#command-reference) · [ **Architecture** ](#architecture) · [ **Performance** ](#performance) · [ **Security** ](#safety--security) · [ **Contributing** ](./CONTRIBUTING.md)

> *Trading from the cursor. The chart, the book, and the trigger — one blinking line.*

</div>

---

## Why this exists

Trading perps from a web UI is fine — until you want **speed, scriptability, and signal density**. Flash Magic Terminal is a single-binary CLI that:

- Commits trades on **MagicBlock's ephemeral rollup** — ~200–300 ms typical end-to-end
- Settles state to **Solana L1** in the background
- Speaks **natural language** — `yo open a sol long for ten dollars at 2x` ≡ `long SOL 10 2x`
- Bundles **TP / SL atomically** with the open instruction
- Performs **atomic reverse** (close + reopen opposite side) in **one** ER transaction
- Renders a **live market monitor** (Pyth Hermes + on-chain OI + L/S ratio) inside the terminal
- Carries a strict **signing guard**: rate limits, per-trade caps, audit log, keypair zeroing on disconnect

Everything a power user wants from a serious trading desk — without leaving the prompt.

## Install

```bash
# macOS via Homebrew
brew tap Abdr007/flash-magic
brew install flash-magic

# Linux / macOS via npm (Node 22+)
npm install -g flash-magic-terminal
```

Then:

```bash
magic            # interactive REPL — runs first-run wizard automatically
magic init       # one-prompt setup wizard (or run with --quick for zero prompts)
magic markets    # one-shot: list every tradable asset
```

Both `magic` and `flash-magic` binaries ship — use the latter on systems where `magic` collides with ImageMagick.

> Requires **Node 22+**. Tested on macOS and Linux.

## First-run flow

1. **Wallet picker** — pick a saved wallet, import a keypair file, or create a new one. Keypairs live in `~/.config/solana/<name>.json` with mode `0600`. The CLI never copies key material across files.
2. **Connect** — banner shows network · pool · program · router · wallet.
3. **Trade**.

## Quickstart

```
flash › account                       # Flash Account vs wallet, side-by-side
flash › deposit USDC 50               # fund the basket
flash › long SOL 5 2x                 # open SOL long, $5 collateral, 2x leverage
flash › monitor                       # live market table (Pyth + ER)
flash › close sol long                # close it
flash › withdraw USDC 50              # pull back to wallet
```

## Command reference

### Trading

| Command | Effect |
|---|---|
| `long SOL 5 2x` / `short BTC 100 3x` | Open by side-first |
| `open SOL long 5 2 tp 100 sl 70` | Open with inline TP+SL (atomic, single tx) |
| `close SOL long` | Market close |
| `close 50% of SOL long` | Partial close by percent |
| `close $20 of SOL long` | Partial close by USD amount |
| `close all` | Market-close every open position |
| `reverse SOL long` | **Atomic** flip (close + reopen opposite side) |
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

### Key modules

| Path | Role |
|---|---|
| `src/cli/terminal.ts` | REPL, command dispatch, wallet/rpc subcommands |
| `src/cli/interpreter.ts` | Natural-language parser (688 LOC) — free word order, fuzzy markets, number words |
| `src/cli/v2-market-monitor.ts` | TUI monitor: Pyth Hermes + ER OI |
| `src/client/magic-client.ts` | Flash Magic SDK wrapper; trade hot path with cached oracle, atomic reverse, blockhash warmer |
| `src/data/pyth-prices.ts` | Pyth Hermes + Benchmark for live prices and 24h change |
| `src/data/volume-indexer.ts` | In-process Anchor event indexer (24h volume aggregation) |
| `src/network/rpc-manager.ts` | Multi-endpoint RPC manager with persistence |
| `src/wallet/walletManager.ts` | Keypair loading, idle-timeout disconnect, balance reads |
| `src/security/signing-guard.ts` | Rate limits + max-trade caps + audit log |

## Configuration

Precedence: **env vars > `~/.magic/config.json` > defaults**.

See [`.env.example`](./.env.example) for the full list. Common overrides:

```bash
MAGIC_L1_RPC_URL=https://your-helius-or-quicknode-url
MAX_LEVERAGE=20
SESSION_TIMEOUT_MS=0   # disable wallet idle-disconnect entirely
```

The `rpc` subcommands write directly to `~/.magic/config.json`.

## Performance

| Operation | Typical |
|---|---|
| Open / close / reverse | **~200–300 ms** end-to-end |
| Atomic reverse (single ER tx) | **~250 ms** |
| Pyth fetch (warm) | **~100 ms** |
| ER market read (all 27+ markets) | **one batched call** |

Hot-path optimisations:

- Oracle price cache, warmed at startup and refreshed on use
- Blockhash warmer running on its own interval
- ER router health-pinged in background
- `skipConfirm` on submit; background watcher surfaces real on-chain errors within ~2 s

## Safety & security

- **Signing guard** (`src/security/signing-guard.ts`): max collateral, max leverage, max position size, max trades/minute, min inter-trade delay
- **Persistent kill switch** (`~/.magic/disabled`): refuses signing across restarts; survives `git checkout`
- **Trade-side mutex** prevents concurrent submission
- **Program-ID allowlist** — every instruction's `programId` checked before signing
- **Keypair hygiene**: secret bytes zeroed on `wallet disconnect` / SIGTERM / uncaughtException; integrity check before every sign
- **Chain-truth verification** on withdraws — ATA + basket dual signal, never reports failure when funds moved
- **Sentinel-aware journals** — `'already-landed'` / `'expired-but-landed'` are filtered out of solscan URLs and audit history
- **SSRF defence** on RPC URLs — rejects RFC1918, link-local, IMDS (169.254.169.254), IPv4-mapped private addresses
- **Audit log** at `~/.magic/signing-audit.log` (no key material ever written; ed25519-key shapes redacted from logger output)
- **Background error watcher** fetches the tx and surfaces on-chain Anchor errors after submit
- **`.env` and `.magic/` gitignored**; wallet + config files written with mode `0600`

See [SECURITY.md](./SECURITY.md) for the disclosure policy and [THREAT_MODEL.md](./THREAT_MODEL.md) for assets, adversaries, and trust boundaries.

## Testing

```bash
npm test                  # unit + property tests (~200 cases)
npm run test:property     # property-based money-math invariants (fast-check)
npm run test:integration  # devnet lifecycle (self-skips when secrets unset)
npm run typecheck         # strict TS
npm run lint              # ESLint
```

- **Unit / dispatch** — 116-case parser → schema matrix, plus targeted tests for `composeBalanceMap`, `OracleExponentCache`, `verifyKeypairIntact`, `verifyWithdrawLanded`, `inferL1AuditType`, and snapshot tests for `renderCard`.
- **Property** — invariants on `priceToNumber`, `liquidationPriceEstimate`, `pnlUsd`, `effectiveLeverage`, `feeUsdEstimate`, `liquidationDistance`, plus all of `format.ts` (no NaN / Infinity leaks under any input).
- **Integration** — full devnet lifecycle (`connect → markets → oracle → portfolio → preview → balances`), gated on `MAGIC_TEST_KEYPAIR_BASE58` + `MAGIC_TEST_DEVNET_RPC` env. Writes are gated separately on `MAGIC_TEST_RUN_WRITES=1`.

Probe scripts in [`scripts/`](./scripts) exercise the live ER for OI, prices, market status, trade gates.

## Production readiness

| Feature | State |
|---|---|
| Trade execution (open / close / reverse / limit / triggers) | ✅ |
| Free word-order natural-language parser | ✅ |
| RPC failover (manual) | ✅ via `rpc set / add / remove` |
| Auto RPC failover on health degradation | ✅ slot-lag + latency probes, 60 s cooldown |
| State reconciliation on startup | ✅ pulls live state every 60 s + post-trade verify |
| 24 h volume in monitor (fstats.io + indexer fallback) | ✅ |
| Pyth schedule-driven market hours | ✅ per [docs.pyth.network](https://docs.pyth.network/price-feeds/core/market-hours) |
| Signing guard + audit log | ✅ |
| Strict TS, ESLint, dispatch matrix tests | ✅ |

## Roadmap

See [CHANGELOG.md](./CHANGELOG.md) for the running ledger.

- Plugin loader v2 (community tool packs)
- Strategy DSL — `if SOL > 200 then close all` style automations
- Per-market 24 h volume from a Magic V2 indexer once the off-chain feed is published (currently uses fstats V1 numbers as a proxy for overlapping markets)

## Contributing

PRs welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) for the workflow, coding conventions, and how to run the dispatch matrix locally.

By participating you agree to the [Code of Conduct](./CODE_OF_CONDUCT.md).

## License

MIT — see [LICENSE](./LICENSE).

## Acknowledgements

- [Flash Trade](https://flash.trade) — protocol
- [MagicBlock](https://www.magicblock.gg) — ephemeral rollups powering sub-second confirms
- [Pyth Network](https://pyth.network) — price feeds & 24 h benchmark

---

<div align="center">

> *Built for traders who want the chart, the book, and the trigger pipeline in **one blinking cursor**.*

<sub>◆  flash magic terminal  ◆</sub>

</div>
