import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { evaluateChained } from "./profit.js";
import type { PoolRef } from "../types.js";

const MINT = new PublicKey("11111111111111111111111111111111");

function pool(
  venue: PoolRef["venue"],
  quote: bigint,
  base: bigint,
  feeBps: number,
): PoolRef {
  return {
    venue,
    address: MINT,
    mint: MINT,
    quoteMint: MINT,
    quoteReserve: quote,
    baseReserve: base,
    feeBps,
    extra: {},
  };
}

test("chained eval uses buy output as sell input", () => {
  const cheap = pool("pumpswap", 100_000_000_000n, 1_000_000_000_000_000n, 30);
  const rich = pool("meteora-damm-v2", 103_000_000_000n, 1_000_000_000_000_000n, 25);
  const ev = evaluateChained(cheap, rich, 1_000_000_000n);
  assert.equal(ev.sellQuote.amountIn, ev.tokens);
  assert.equal(ev.sellQuote.amountIn, ev.buyQuote.amountOut);
  assert.ok(!ev.skipReason, ev.skipReason);
  assert.ok(ev.netProfit !== 0n || ev.solOut > 0n);
});

test("absurd reserve ratio is skipped not traded", () => {
  const a = pool("pumpswap", 1_000_000_000n, 1_000_000_000_000n, 30);
  const b = pool("meteora-damm-v2", 50_000_000_000n, 1_000_000_000n, 25);
  const ev = evaluateChained(a, b, 1_000_000n);
  assert.ok(ev.suspicious || ev.skipReason?.includes("SUSPICIOUS"));
});
