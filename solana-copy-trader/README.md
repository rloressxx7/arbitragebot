# Solana PumpAPI Copy Trader

Standalone copy-trading module. It does not modify or replace the arbitrage engine.

## Behavior

- Consumes the free PumpAPI WebSocket stream at `wss://stream.pumpapi.io/`.
- Filters trade events to the configured target wallet.
- On a target buy, creates a fixed-size buy intent (default `0.05 SOL`).
- On a target sell, mirrors the percentage of the target's token balance sold, using the stream's pre/post balances. If the percentage cannot be established safely, it skips the sell.
- Deduplicates signatures and persists position/daily counters in `state.json`.
- Defaults to DRY RUN. Live mode uses PumpAPI local transactions: PumpAPI returns an unsigned transaction; the bot signs locally and sends it through the configured RPC. The private key is never sent to PumpAPI.

## Setup

Node.js 20+ recommended.

```bash
cd solana-copy-trader
npm install
cp .env.example .env
```

Set `COPY_WALLET_PUBLIC_KEY`, `COPY_WALLET_SECRET_KEY` and a reliable `RPC_URL` in the local `.env`. The secret is base58 and must never be committed or pasted into chat. Use a dedicated wallet funded only with the amount you are prepared to risk.

## Run safely first

```bash
npm run typecheck
npm run start
```

Keep `DRY_RUN=true` and `ENABLE_LIVE=false`. Confirm the target's buys/sells are detected and that the computed sell fractions match Solscan before considering live mode.

## Live mode

Only after reviewing dry-run logs and funding a dedicated wallet, set both:

```env
DRY_RUN=false
ENABLE_LIVE=true
```

Then restart. The bot uses PumpAPI's local-transaction mode and signs in-process. PumpAPI documents that local transactions return raw unsigned transaction bytes. Check compatibility of the installed Solana transaction SDK with PumpAPI's current transaction version before enabling live mode; a failed compatibility check must stop trading, not fall back to remote signing.

## Important

- This is not financial advice and copy trading can lose the entire amount.
- Target sells are mirrored proportionally; if stream balance deltas are missing, the bot skips instead of guessing.
- A fixed 0.05 SOL buy is per detected buy event. Multiple target buys can create multiple positions; caps limit exposure.
- No profit guarantee, stop-loss is not implemented in this initial version.
