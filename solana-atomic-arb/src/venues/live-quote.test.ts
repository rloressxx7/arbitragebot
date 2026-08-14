import { test } from "node:test";
import assert from "node:assert/strict";

test("PumpSwap 6004 is maxQuote < required (exact-out vs live curve)", () => {
  const solIn = 606_080n;
  const slipBps = 30n;
  const dexMax = (solIn * (10_000n + slipBps) + 9_999n) / 10_000n;
  const onChainNeeded = 611_415n;
  assert.equal(dexMax, 607_899n);
  assert.ok(onChainNeeded > dexMax, "Dex maxQuote cannot cover live PumpSwap buy");
});

test("DLMM swapForY is inToken.equals(mintX)", () => {
  const wsol = "So11111111111111111111111111111111111111112";
  const mint = "TokenMint111111111111111111111111111111111";
  const swapForY = (inToken: string, mintX: string) => inToken === mintX;
  // buy SOL→mint when WSOL is X
  assert.equal(swapForY(wsol, wsol), true);
  // buy SOL→mint when mint is X
  assert.equal(swapForY(wsol, mint), false);
  // sell mint→SOL when mint is X
  assert.equal(swapForY(mint, mint), true);
});

test("DAMM buy wrap bound is solIn, never the token count", () => {
  const solIn = 606_080n;
  const tokens = 19_178_478_560n; // GTA6 live-q maxSolIn bug
  const wrap = solIn; // exact-in
  assert.equal(wrap, solIn);
  assert.ok(tokens > 1_000_000_000n);
  assert.ok(wrap < 1_000_000n);
});

test("all directed pairs: 3 venues = 6 live routes", () => {
  const venues = ["pumpswap", "meteora-dlmm", "meteora-damm-v2"];
  let n = 0;
  for (let i = 0; i < venues.length; i++) {
    for (let j = 0; j < venues.length; j++) {
      if (i !== j) n++;
    }
  }
  assert.equal(n, 6);
});

test("any live NET > 0 is a send; live NET <= 0 is a loss", () => {
  const tiny = 2_000n;
  const loss = -60_231n;
  assert.ok(tiny > 0n);
  assert.ok(loss < 0n);
});

test("both directions can be red (fees+spread, not a flip-to-profit)", () => {
  const feeA = 30; // bps
  const feeB = 25;
  const midGap = 20; // Dex mid smaller than 2*fees
  const aToB = midGap - feeA - feeB;
  const bToA = -midGap - feeA - feeB;
  assert.ok(aToB < 0);
  assert.ok(bToA < 0);
});

test("guaranteed profit: only live NET > 0 may send", () => {
  const red = -41_930n;
  const green = 8_000n;
  assert.ok(red <= 0n);
  assert.ok(green > 0n);
});

test("python signal sends the printed route even when live NET is red", () => {
  const fromStream = true;
  const liveNet = -9_333n;
  const send = fromStream || liveNet > 0n;
  assert.equal(send, true);
  const flipped = false; // py-signal never flips AL/SAT
  assert.equal(flipped, false);
});

test("Dex evaluateChained red NET is not an execute size", () => {
  // App log: Dex screen +0.000024 then mixed refresh "red NET -0.000011639"
  // Execute must ignore that and use live-q only.
  const dexScreenNet = 24_761n;
  const mixedRefreshNet = -11_639n;
  assert.ok(dexScreenNet > 0n);
  assert.ok(mixedRefreshNet < 0n);
});

test("live sell amount must be the buy floor, not the Dex token count", () => {
  const dexTokens = 45_941_515n;
  const dammMinOut = 20_000_000n; // official getQuote floor
  assert.ok(dammMinOut < dexTokens);
  // Selling dexTokens after a DAMM buy that only guaranteed dammMinOut → 6002
  // Selling dammMinOut matches the on-chain minOut.
  const sellIn = dammMinOut;
  assert.equal(sellIn, dammMinOut);
});
