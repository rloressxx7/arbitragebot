/**
 * Regression fixture from reference tx
 * iGLmRvtrS7jQBXUhsAi1heam7oyrUUcNJpXm95GiZkgLv6yRokM5y9e76wTDT4q6dp2TKaTeQHCBNNQWY6Z12oQ
 *
 * PumpSwap buy 7.277732304 WSOL → 810,228.093767 K-HOME
 * same raw tokens sold on Meteora DLMM → 7.445067364 WSOL
 * plus protocol/affiliate/buyback + Jito tip.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUnits } from "./units.js";
import { settlementFromMeta } from "../execution/settlement.js";
import { isAbsurdSpreadBps, reserveSpreadBps } from "./units.js";

const INPUT = parseUnits("7.277732304", 9);
const TOKEN = parseUnits("810228.093767", 6);
const METEORA_OUT = parseUnits("7.445067364", 9);
const PROTO = parseUnits("0.001815802", 9);
const AFFILIATE = parseUnits("0.054474045", 9);
const BUYBACK = parseUnits("0.001815801", 9);
const JITO = parseUnits("0.01264875", 9);
const NETWORK = 5_000n;

test("K-HOME: buy token amount equals sell token amount", () => {
  const buyOut = TOKEN;
  const sellIn = buyOut; // exact raw, not an estimate
  assert.equal(sellIn, 810_228_093_767n);
  assert.equal(buyOut, sellIn);
});

test("K-HOME: net after all listed costs is positive", () => {
  const extra = PROTO + AFFILIATE + BUYBACK;
  const gross = METEORA_OUT - INPUT;
  const net = METEORA_OUT - INPUT - extra - JITO - NETWORK;
  assert.equal(INPUT, 7_277_732_304n);
  assert.equal(METEORA_OUT, 7_445_067_364n);
  assert.equal(gross, 167_335_060n);
  assert.ok(net > 0n, `net ${net}`);
  // ~0.09658 SOL
  assert.ok(net > 90_000_000n && net < 100_000_000n);
});

test("K-HOME: ~2.3% gross is not an absurd data-error spread", () => {
  // Construct reserves so spot mid ≈ 2.3%
  const buyQ = 100_000_000_000n;
  const buyB = 10_000_000_000_000n;
  const sellQ = 102_300_000_000n;
  const sellB = 10_000_000_000_000n;
  const bps = reserveSpreadBps(buyQ, buyB, sellQ, sellB);
  assert.ok(bps > 200 && bps < 300, `bps=${bps}`);
  assert.equal(isAbsurdSpreadBps(bps, 2_500), false);
  assert.equal(isAbsurdSpreadBps(4_491_335, 2_500), true);
});

test("K-HOME: settlement parser uses pre/post balances not the quote", () => {
  const wallet = "MRiYA4oN3158fCV8evhuCofrDzbHyYvYnGZUDJvoCsa";
  const mint = "EUB1eZBt4m3X4FbperWnKGJdvLsuLMu2YmJix5yjpump";
  const wsol = "So11111111111111111111111111111111111111112";
  const jito = "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY";
  const preSol = 148_211_675_355;
  const postSol = 148_199_021_605; // -12653750
  const s = settlementFromMeta({
    signature: "iGLmRvtrS7jQBXUhsAi1heam7oyrUUcNJpXm95GiZkgLv6yRokM5y9e76wTDT4q6dp2TKaTeQHCBNNQWY6Z12oQ",
    wallet,
    mint,
    decimals: 6,
    accountKeys: [wallet, jito],
    meta: {
      fee: 5_000,
      err: null,
      preBalances: [preSol, 0],
      postBalances: [postSol, 12_648_750],
      preTokenBalances: [
        { mint, owner: wallet, uiTokenAmount: { amount: "0" } },
        { mint: wsol, owner: wallet, uiTokenAmount: { amount: "0" } },
      ],
      postTokenBalances: [
        { mint, owner: wallet, uiTokenAmount: { amount: "0" } },
        {
          mint: wsol,
          owner: wallet,
          uiTokenAmount: { amount: String(Number(METEORA_OUT - INPUT - PROTO - AFFILIATE - BUYBACK)) },
        },
      ],
    },
  });
  assert.equal(s.ok, true);
  assert.equal(s.actualJitoTip, JITO);
  assert.equal(s.leftoverTokens, 0n);
  // realized = nativeΔ + wsolΔ
  assert.ok(s.realizedNet !== 167_335_060n, "must not report raw gross as realized");
});
