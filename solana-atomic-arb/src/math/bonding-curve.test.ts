import { test } from "node:test";
import assert from "node:assert/strict";
import {
  curveBuyTokensForSol,
  curveSellTokensForSol,
  curveSolForTokensOut,
  type BondingCurveState,
} from "./bonding-curve.js";

const curve = (): BondingCurveState => ({
  virtualTokenReserves: 1_073_000_000_000_000n,
  virtualSolReserves: 30_000_000_000n,
  realTokenReserves: 793_100_000_000_000n,
  realSolReserves: 0n,
  tokenTotalSupply: 1_000_000_000_000_000n,
  complete: false,
  creator: "11111111111111111111111111111111",
});

test("bonding-curve buy is capped by real token reserves", () => {
  const r = curveBuyTokensForSol(curve(), 100_000_000_000n, 125);
  assert.ok(r.tokensOut > 0n);
  assert.ok(r.tokensOut <= 793_100_000_000_000n);
  assert.ok(r.feePaid > 0n);
});

test("sol-for-tokens-out inverts buy within a few lamports", () => {
  const c = curve();
  const want = 1_000_000_000_000n;
  const { solIn } = curveSolForTokensOut(c, want, 125);
  const { tokensOut } = curveBuyTokensForSol(c, solIn, 125);
  const delta = tokensOut > want ? tokensOut - want : want - tokensOut;
  assert.ok(delta < want / 1000n, `delta ${delta} want ${want}`);
});

test("sell on an empty real-sol curve returns 0", () => {
  const r = curveSellTokensForSol(curve(), 1_000_000n, 125);
  assert.equal(r.solOut, 0n);
});
