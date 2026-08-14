import { test } from "node:test";
import assert from "node:assert/strict";
import {
  __ingestStreamEvent,
  __resetStream,
  allStreamOpps,
  analyzeStreamArb,
  decodePumpApiFrame,
  streamTake,
  streamTicksForMint,
} from "./stream.js";

const APP = "49nkLrXi8nCZBVKsShDNasEtPe4Vn1mx9Xbr3kTa8pTL";
const WSOL = "So11111111111111111111111111111111111111112";

function tick(args: {
  mint: string;
  poolId: string;
  pool: string;
  price: number;
  quoteMint?: string;
}) {
  __ingestStreamEvent({
    mint: args.mint,
    poolId: args.poolId,
    pool: args.pool,
    price: args.price,
    quoteMint: args.quoteMint ?? WSOL,
    tokensInPool: 1_000_000,
  });
}

test("0.5% fee: take only when stream mid is strictly above fee", () => {
  assert.equal(streamTake(50, 50), false);
  assert.equal(streamTake(49, 50), false);
  assert.equal(streamTake(51, 50), true);
  assert.equal(streamTake(126, 50), true); // App 1.26%
  assert.equal(streamTake(9559, 50), true);
});

test("App 1.26% mid after 0.5% fee is a take (Python board)", () => {
  __resetStream();
  tick({
    mint: APP,
    poolId: "Gb33gtH6PVQFAvdXmT9S3EW6FtnL7NkwJeYdbxQ3HyiZ",
    pool: "meteora-dlmm",
    price: 0.0000146527,
  });
  tick({
    mint: APP,
    poolId: "GsCPwMcUHvP2aiBSz55jTrTrpuE6tahZ322Qg7gxYhVG",
    pool: "meteora-dlmm",
    price: 0.0000147287,
  });
  tick({
    mint: APP,
    poolId: "95xZPagGKdaZgFDeNx1dxfkUYzFVk53geU7mFa58qffW",
    pool: "pump-amm",
    price: 0.0000148378,
  });
  assert.equal(streamTicksForMint(APP).length, 3);
  const o = analyzeStreamArb(APP);
  assert.ok(o);
  assert.ok(o!.marginBps > 120 && o!.marginBps < 140);
  assert.ok(o!.netBps > 70); // 1.26% - 0.5%
  assert.equal(o!.minPoolType, "meteora-dlmm");
  assert.equal(o!.maxPoolType, "pump-amm");
  assert.equal(o!.minPoolId, "Gb33gtH6PVQFAvdXmT9S3EW6FtnL7NkwJeYdbxQ3HyiZ");
});

test("0.40% mid is below 0.5% fee — skip", () => {
  __resetStream();
  const mint = "11111111111111111111111111111112";
  tick({ mint, poolId: "11111111111111111111111111111113", pool: "pump-amm", price: 1.0 });
  tick({
    mint,
    poolId: "11111111111111111111111111111114",
    pool: "meteora-damm-v2",
    price: 1.004,
  });
  assert.equal(analyzeStreamArb(mint), null);
});

test("95% stream mid is a python-signal candidate", () => {
  __resetStream();
  const mint = "72Jp8y5bhRSPUb54JiqFsVthA2PmqaxRQU1NAfJVpump";
  tick({
    mint,
    poolId: "5mL2gwM6Xb6qjh1F4i7V9whNrXZv15XQJtsJd9CD7i72",
    pool: "pump-amm",
    price: 0.0000000579,
  });
  tick({
    mint,
    poolId: "E5L4qGTvd8wQ5joYUAuLxMsZ5e2fHWoAoKwyCDfg3TQH",
    pool: "meteora-damm-v2",
    price: 0.0000001132,
  });
  const o = analyzeStreamArb(mint);
  assert.ok(o);
  assert.ok(o!.marginBps > 9_000);
  assert.ok(o!.netBps > 8_900);
  const all = allStreamOpps();
  assert.equal(all.length, 1);
  assert.equal(all[0]!.mint, mint);
});

test("binary pumpapi frame decodes like the official ws example", () => {
  const ev = {
    mint: "Abc1111111111111111111111111111111111111111",
    poolId: "Pool11111111111111111111111111111111111111",
    pool: "pump-amm",
    price: 0.001,
  };
  const buf = Buffer.from(JSON.stringify(ev), "utf8");
  assert.equal(JSON.parse(decodePumpApiFrame(buf)).price, 0.001);
  assert.equal(JSON.parse(decodePumpApiFrame(buf.toString("utf8"))).pool, "pump-amm");
});

test("python ingest keeps any pool with mint+poolId+price (no venue filter)", () => {
  __resetStream();
  const mint = "DydEpiCBLEoXiPMj58pi5jDsypibDWuduRnkkPPvqqw5";
  __ingestStreamEvent({
    mint,
    poolId: "7KP9wZYngxvVNz69aAsDS2ufLeChBXV16QJASfp6Nbms",
    pool: "some-new-dex",
    price: 0.000012752,
  });
  __ingestStreamEvent({
    mint,
    poolId: "9gJJQxFH7GEbFcGPNLS8YkkFKEXsVKtQSKe7Tmuo411Z",
    pool: "pump-amm",
    price: 0.0000129551,
  });
  assert.equal(streamTicksForMint(mint).length, 2);
  const o = analyzeStreamArb(mint);
  assert.ok(o);
  assert.ok(o!.marginBps > 150);
});

test("WSOL typo (...11111) still counts as SOL quote", () => {
  __resetStream();
  const mint = "DydEpiCBLEoXiPMj58pi5jDsypibDWuduRnkkPPvqqw5";
  tick({
    mint,
    poolId: "7KP9wZYngxvVNz69aAsDS2ufLeChBXV16QJASfp6Nbms",
    pool: "meteora-damm-v2",
    price: 0.000012752,
    quoteMint: "So11111111111111111111111111111111111111111",
  });
  tick({
    mint,
    poolId: "9gJJQxFH7GEbFcGPNLS8YkkFKEXsVKtQSKe7Tmuo411Z",
    pool: "pump-amm",
    price: 0.0000129551,
    quoteMint: "So11111111111111111111111111111111111111112",
  });
  const o = analyzeStreamArb(mint);
  assert.ok(o);
  assert.ok(o!.marginBps > 150); // ~1.59%
});
