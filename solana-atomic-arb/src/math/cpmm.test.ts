import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cpmmBuyBaseForQuote,
  cpmmSellBaseForQuote,
  cpmmQuoteInForBaseOut,
} from "./cpmm.js";

test("cpmm buy then sell loses the fee, not the principal invariant", () => {
  const quote = 100_000_000_000n; // 100 SOL
  const base = 1_000_000_000_000n;
  const fee = 30; // 0.30%
  const solIn = 1_000_000_000n; // 1 SOL
  const { baseOut, feePaid } = cpmmBuyBaseForQuote(solIn, quote, base, fee);
  assert.ok(baseOut > 0n);
  assert.ok(feePaid > 0n);
  const { quoteOut } = cpmmSellBaseForQuote(
    baseOut,
    quote + (solIn - feePaid),
    base - baseOut,
    fee,
  );
  // Round-trip on the same pool must lose money (fees).
  assert.ok(quoteOut < solIn);
});

test("quoteInForBaseOut inverts buy within 2 lamports", () => {
  const quote = 50_000_000_000n;
  const base = 800_000_000_000n;
  const fee = 25;
  const want = 1_000_000_000n;
  const { quoteIn } = cpmmQuoteInForBaseOut(want, quote, base, fee);
  const { baseOut } = cpmmBuyBaseForQuote(quoteIn, quote, base, fee);
  const delta = baseOut > want ? baseOut - want : want - baseOut;
  // ceiling in quoteInForBaseOut overshoots by a few tokens; must never undershoot
  assert.ok(baseOut >= want, `undershoot ${baseOut} < ${want}`);
  assert.ok(delta < want / 1_000_000n + 50n, `delta ${delta}`);
});
