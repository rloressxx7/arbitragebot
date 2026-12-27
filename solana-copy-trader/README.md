# Solana PumpAPI Copy Trader

Standalone copy-trading module. It does not modify or replace the arbitrage engine.

## Behavior

- Consumes the free PumpAPI WebSocket stream at `wss://stream.pumpapi.io/`.
- Filters trade events to the configured target wallet.
- On a target buy, creates a fixed-size buy intent (default `0.05 SOL`).
- On a target sell, mirrors the percentage of the target's token balance sold, using the stream's pre/post balances. If the percentage cannot be established safely, it skips the sell.
- Deduplicates signatures and persists position/daily counters in `state.json`.
- Defaults to DRY RUN. Live mode uses PumpAPI Lightning execution with a PumpAPI API key stored locally in `.env`. PumpAPI handles signing and broadcast; the raw private key is not stored in this bot.

## Setup

Node.js 20+ recommended.

```bash
cd solana-copy-trader
npm install
cp .env.example .env
```

Create a dedicated trading wallet and generate its PumpAPI `apiKey` on the official Trade API page (`https://pumpapi.io/trade-api`). Put `PUMPAPI_API_KEY` and the matching `COPY_WALLET_PUBLIC_KEY` in your local `.env`. Keep the API key private and never commit it or paste it into chat. Fund only this dedicated wallet with the amount you are prepared to risk.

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

Then restart. The bot submits trades through PumpAPI Lightning using the local API key. PumpAPI reports transaction signatures and errors in its response; inspect every signature on Solscan.

## Important

- This is not financial advice and copy trading can lose the entire amount.
- Target sells are mirrored proportionally; if stream balance deltas are missing, the bot skips instead of guessing.
- A fixed 0.05 SOL buy is per detected buy event. Multiple target buys can create multiple positions; caps limit exposure.
- No profit guarantee, stop-loss is not implemented in this initial version.
