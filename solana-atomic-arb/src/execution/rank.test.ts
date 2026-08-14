import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { pickBest, scoreOpportunity } from "./rank.js";
import type { ArbOpportunity, PoolRef } from "../types.js";

const M = new PublicKey("11111111111111111111111111111111");

function pool(venue: PoolRef["venue"], liq: bigint): PoolRef {
  return {
    venue,
    address: M,
    mint: M,
    quoteMint: M,
    quoteReserve: liq,
    baseReserve: 1_000_000_000_000n,
    feeBps: 25,
    extra: {},
  };
}

function opp(
  mid: number,
  net: bigint,
  buy: PoolRef["venue"],
  sell: PoolRef["venue"],
  liq = 2_000_000_000n,
): ArbOpportunity {
  return {
    mint: M,
    symbol: "T",
    buy: pool(buy, liq),
    sell: pool(sell, liq),
    solIn: 1_000_000n,
    tokens: 1n,
    solOut: 1_100_000n,
    venueFees: 0n,
    networkFees: 5_000n,
    jitoTip: 0n,
    netProfit: net,
    buyQuote: { venue: buy, side: "buy", amountIn: 1n, amountOut: 1n, venueFeeLamports: 0n, priceImpactBps: 0 },
    sellQuote: { venue: sell, side: "sell", amountIn: 1n, amountOut: 1n, venueFeeLamports: 0n, priceImpactBps: 0 },
    spreadBps: mid,
  };
}

test("realistic 3% mid on fat PS+DAMM beats fake 22% DLMM", () => {
  const fake = opp(2288, 127_000n, "meteora-dlmm", "meteora-damm-v2", 200_000_000n);
  const real = opp(45, 20_000n, "pumpswap", "meteora-damm-v2", 2_000_000_000n);
  assert.ok(scoreOpportunity(real) > scoreOpportunity(fake));
  const picked = pickBest([fake, real], new Set());
  assert.equal(picked?.buy.venue, "pumpswap");
});

test("cooled mint is skipped", () => {
  const a = opp(40, 10_000n, "pumpswap", "meteora-damm-v2");
  const none = pickBest([a], new Set([M.toBase58()]));
  assert.equal(none, null);
});
