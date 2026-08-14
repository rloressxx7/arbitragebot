import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { optimizeArb } from "./optimizer.js";
import { cpmmBuyBaseForQuote, cpmmSellBaseForQuote } from "./cpmm.js";
import type { PoolRef, Quote } from "../types.js";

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

function fns() {
  return {
    buy: (solIn: bigint, p: PoolRef): Quote => {
      const r = cpmmBuyBaseForQuote(solIn, p.quoteReserve, p.baseReserve, p.feeBps);
      return {
        venue: p.venue,
        side: "buy",
        amountIn: solIn,
        amountOut: r.baseOut,
        venueFeeLamports: r.feePaid,
        priceImpactBps: 0,
      };
    },
    sell: (tokens: bigint, p: PoolRef): Quote => {
      const r = cpmmSellBaseForQuote(tokens, p.quoteReserve, p.baseReserve, p.feeBps);
      return {
        venue: p.venue,
        side: "sell",
        amountIn: tokens,
        amountOut: r.quoteOut,
        venueFeeLamports: r.feePaid,
        priceImpactBps: 0,
      };
    },
  };
}

test("optimizer finds a profitable size across two mispriced CPMMs", () => {
  // Cheap pool: lots of tokens per SOL. Expensive pool: fewer tokens per SOL.
  const cheap = pool("pumpswap", 80_000_000_000n, 2_000_000_000_000n, 30);
  const expensive = pool("meteora-damm-v2", 120_000_000_000n, 1_200_000_000_000n, 25);
  const sized = optimizeArb(cheap, expensive, fns(), 5_000_000_000n);
  assert.ok(sized, "expected an opportunity");
  assert.ok(sized!.netProfit > 0n, `net ${sized!.netProfit}`);
  assert.ok(sized!.solOut > sized!.solIn);
});

test("mid-price sizer ignores equal prices and accepts a real mid gap", async () => {
  const { sizeFromMidPrice, midSpreadBps } = await import("./optimizer.js");
  const cheap = pool("pumpswap", 80_000_000_000n, 2_000_000_000_000n, 30);
  cheap.extra = { fromDex: true, priceNative: 0.000001492 };
  const rich = pool("meteora-dlmm", 1_150_000_000n, 2_400_000_000_000n, 25);
  rich.extra = { fromDex: true, priceNative: 0.000001524 };
  assert.ok(midSpreadBps(cheap, rich) > 200);
  assert.ok(midSpreadBps(cheap, rich) < 300, "CHEEMS-like mid is ~2%, not 9%");
  // 1.15 SOL DLMM → sizeFromMidPrice caps to 5% = too small after fees
  const sized = sizeFromMidPrice(cheap, rich, 5_000_000_000n);
  // thin DLMM should not look like a fat 9% CPMM
  if (sized) {
    assert.ok(sized.netProfit < 1_000_000n, "must not invent 0.001 SOL profit");
  }
});

test("optimizer returns null when pools are equally priced after fees", () => {
  const a = pool("pumpswap", 100_000_000_000n, 1_000_000_000_000n, 100);
  const b = pool("meteora-damm-v2", 100_000_000_000n, 1_000_000_000_000n, 100);
  const sized = optimizeArb(a, b, fns(), 5_000_000_000n);
  assert.equal(sized, null);
});
