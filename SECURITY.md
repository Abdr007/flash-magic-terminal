# Security Policy

## Supported versions

This project is in active development. Only the `master` branch receives security fixes.

## Reporting a vulnerability

**Do not open a public issue for security vulnerabilities.**

Email reports to **xoheb@flash.trade** with:

- A description of the vulnerability
- Reproduction steps (or PoC)
- The commit hash you tested against
- Your suggested fix (if any)

You'll get an acknowledgement within **48 hours** and a status update within **7 days**. Please give us 90 days to ship a fix before public disclosure.

## What's in scope

- Anything that could leak or corrupt a user's keypair
- Anything that could cause a trade to be signed with parameters the user didn't approve
- Anything that bypasses the signing guard (rate limit, max collateral, max leverage, max position size)
- Anything that could exhaust user funds via crafted RPC / oracle / SDK responses
- Path traversal / arbitrary file read in wallet import

## Out of scope

- DoS via local resource exhaustion (CLI is single-user by design)
- Self-XSS in terminal output (no browser surface)
- Bugs in upstream SDKs (`@flash_trade/magic-trade-client`, `@solana/web3.js`) — please report those upstream

## Hardening already in place

- Keypair secret bytes are zeroed on `wallet disconnect`
- Keypair integrity verified before every signature
- Signing guard with rate limits, per-trade caps, and audit log
- Wallet files written with mode `0600`
- `.env` and `~/.magic/` are gitignored
- RPC URL validation rejects non-HTTPS and embedded credentials
- Response body size limits prevent OOM from malicious endpoints
- Log files rotated at 10 MB; API keys masked in scrubbed logs

For ongoing audit notes see the project's internal hardening logs (not committed publicly).
