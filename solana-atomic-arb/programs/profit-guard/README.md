# profit-guard

Tiny Solana program. One instruction. Asserts a minimum balance. If the
assertion fails the **entire atomic transaction reverts**.

```
data[0]     mode   0 = lamports, 1 = SPL token amount (offset 64)
data[1..9]  min    u64 little-endian
accounts[0] the account to inspect
```

## Build & deploy

```bash
# needs solana-cli + sbf toolchain (solana-install / agave)
cargo build-sbf
solana program deploy target/deploy/profit_guard.so
```

Put the resulting program id into the bot `.env`:

```
PROFIT_GUARD_PROGRAM_ID=<id>
```

The TypeScript bot already builds the instruction (`src/execution/profit-guard.ts`).
You do **not** have to deploy this for the bot to be economically safe —
the sell-leg `min_out` already reverts the atomic tx if the edge disappeared.
This program is a second, independent on-chain check of the wallet itself.
