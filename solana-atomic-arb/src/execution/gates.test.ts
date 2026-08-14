import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { evaluateChained } from "../math/profit.js";
import { shouldSend } from "./gates.js";
import type { PoolRef, VenueId } from "../types.js";

const MINT = new PublicKey("11111111111111111111111111111111");

const VENUES: VenueId[] = [
  "pumpfun",
  "pumpswap",
  "meteora-dlmm",
  "meteora-damm-v2",
];

function pool(
  venue: VenueId,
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

test("wide watch accepts two thin-but-real venues", async () => {
  const { isExecutableMarkets } = await import("../discovery/dexscreener.js");
  const mint = new PublicKey("11111111111111111111111111111111");
  const ok = isExecutableMarkets({
    mint,
    symbol: "TEST",
    venues: {
      pumpswap: { pairAddress: mint, priceNative: 0.0000012, liquidityQuote: 0.08 },
      "meteora-dlmm": { pairAddress: mint, priceNative: 0.0000013, liquidityQuote: 0.09 },
    },
  });
  assert.equal(ok, true);
  const one = isExecutableMarkets({
    mint,
    symbol: "ONE",
    venues: {
      pumpswap: { pairAddress: mint, priceNative: 0.0000012, liquidityQuote: 5 },
    },
  });
  assert.equal(one, false);
});

test("shouldSend rejects red / suspicious / zero token quotes", () => {
  const cheap = pool("pumpswap", 100_000_000_000n, 1_000_000_000_000_000n, 30);
  const same = pool("meteora-damm-v2", 100_000_000_000n, 1_000_000_000_000_000n, 25);
  const red = evaluateChained(cheap, same, 1_000_000_000n);
  const g = shouldSend(red);
  assert.equal(g.ok, false);
  assert.ok(g.reason);

  const ghost = pool("pumpswap", 1_000_000_000n, 1_000_000_000_000n, 30);
  const lie = pool("meteora-dlmm", 80_000_000_000n, 1_000_000_000n, 25);
  const absurd = evaluateChained(ghost, lie, 1_000_000n);
  assert.equal(shouldSend(absurd).ok, false);
});

test("priority fee is the floor (1 microlamport → 0 extra lamports)", async () => {
  const { pickCuPrice, estimateNetworkCost } = await import("../math/fees.js");
  const micro = pickCuPrice();
  assert.equal(micro, 1);
  const c = estimateNetworkCost({
    cuLimit: 400_000,
    cuPriceMicroLamports: micro,
    jitoTip: 0n,
  });
  assert.equal(c.priorityFee, 0n);
  assert.equal(c.jitoTip, 0n);
  assert.equal(c.baseFee, 5_000n);
  assert.equal(c.total, 5_000n);
});

test("every venue pair is a legal route for chained eval", () => {
  const cheap = (v: VenueId) =>
    pool(v, 100_000_000_000n, 1_000_000_000_000_000n, 30);
  const rich = (v: VenueId) =>
    pool(v, 103_000_000_000n, 1_000_000_000_000_000n, 25);
  let n = 0;
  for (const a of VENUES) {
    for (const b of VENUES) {
      if (a === b) continue;
      const ev = evaluateChained(cheap(a), rich(b), 1_000_000_000n);
      assert.equal(ev.sellQuote.amountIn, ev.buyQuote.amountOut);
      n++;
    }
  }
  assert.equal(n, 12);
});
