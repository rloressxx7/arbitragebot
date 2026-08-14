import { test } from "node:test";
import assert from "node:assert/strict";
import {
  foldTransfersWithAtas,
  parsedIxsToTransfers,
  settlementFromMeta,
} from "./settlement.js";

const WALLET = "MRiYA4oN3158fCV8evhuCofrDzbHyYvYnGZUDJvoCsa";
const MINT = "EUB1eZBt4m3X4FbperWnKGJdvLsuLMu2YmJix5yjpump";
const WSOL = "So11111111111111111111111111111111111111112";
const TOKEN_ATA = "TokenAta11111111111111111111111111111111111";
const WSOL_ATA = "WsolAta111111111111111111111111111111111111";
const BUY_VAULT = "BuyVault11111111111111111111111111111111111";
const SELL_VAULT = "SellVault1111111111111111111111111111111111";
const FEE_ACCT = "62qc2CNXwrYqQScmEdiZFFAnJR262PxWEuNQtxfafNgV";

test("PnL is wallet+transfer fills, never MC or UI avg price", () => {
  // MC went 290k → 321k (+10%) but the fill sold less SOL than spent.
  const tokens = 1_000_000_000n; // 1000 tokens @ 6 dec
  const solIn = 45_000_000n; // 0.045 SOL
  const solOut = 29_000_000n; // 0.029 SOL
  const feeLamports = 5001;
  const s = settlementFromMeta({
    signature: "BuySellSameSig111",
    wallet: WALLET,
    mint: MINT,
    decimals: 6,
    accountKeys: [WALLET],
    tokenAta: TOKEN_ATA,
    wsolAta: WSOL_ATA,
    transfers: [
      { kind: "system", source: WALLET, destination: WSOL_ATA, amount: solIn },
      {
        kind: "spl",
        mint: WSOL,
        source: WSOL_ATA,
        destination: BUY_VAULT,
        amount: solIn,
      },
      {
        kind: "spl",
        mint: MINT,
        source: BUY_VAULT,
        destination: TOKEN_ATA,
        amount: tokens,
      },
      {
        kind: "spl",
        mint: MINT,
        source: TOKEN_ATA,
        destination: SELL_VAULT,
        amount: tokens,
      },
      {
        kind: "spl",
        mint: WSOL,
        source: SELL_VAULT,
        destination: WSOL_ATA,
        amount: solOut,
      },
      { kind: "close", source: WSOL_ATA, destination: WALLET, amount: 0n },
    ],
    meta: {
      fee: feeLamports,
      err: null,
      preBalances: [100_000_000],
      postBalances: [100_000_000 - Number(solIn - solOut) - feeLamports],
      preTokenBalances: [],
      postTokenBalances: [],
    },
  });
  const v = s.verification;
  assert.equal(v.tokensBought, tokens);
  assert.equal(v.tokensSold, tokens);
  assert.equal(v.solSpent, solIn);
  assert.equal(v.solReceived, solOut);
  assert.equal(v.networkFee, 5001n);
  // execution = 0.029 - 0.045 - fee — NOT +10% from MC
  assert.equal(v.executionPnl, solOut - solIn - 5001n);
  assert.ok(v.executionPnl < 0n);
  assert.equal(v.mcAtBuy.includes("n/a"), true);
  assert.ok(v.executionPriceChangePct < 0);
});

test("failed tx records no PnL", () => {
  const s = settlementFromMeta({
    signature: "FailSig",
    wallet: WALLET,
    mint: MINT,
    decimals: 6,
    accountKeys: [WALLET],
    meta: {
      fee: 5000,
      err: { InstructionError: [6, { Custom: 6002 }] },
      preBalances: [10_000_000],
      postBalances: [9_995_000],
    },
  });
  assert.equal(s.ok, false);
  assert.equal(s.verification.executionPnl, 0n);
  assert.ok(s.verification.warnings.some((w) => /failed/i.test(w)));
});

test("token leftover is reported, not silent", () => {
  const bought = 100n;
  const sold = 90n;
  const s = settlementFromMeta({
    signature: "DustSig",
    wallet: WALLET,
    mint: MINT,
    decimals: 6,
    accountKeys: [WALLET],
    tokenAta: TOKEN_ATA,
    wsolAta: WSOL_ATA,
    transfers: [
      { kind: "spl", mint: MINT, source: BUY_VAULT, destination: TOKEN_ATA, amount: bought },
      { kind: "spl", mint: MINT, source: TOKEN_ATA, destination: SELL_VAULT, amount: sold },
      { kind: "spl", mint: WSOL, source: WSOL_ATA, destination: BUY_VAULT, amount: 1_000_000n },
      { kind: "spl", mint: WSOL, source: SELL_VAULT, destination: WSOL_ATA, amount: 900_000n },
    ],
    meta: {
      fee: 5000,
      err: null,
      preBalances: [5_000_000],
      postBalances: [3_900_000],
      preTokenBalances: [{ mint: MINT, owner: WALLET, uiTokenAmount: { amount: "0" } }],
      postTokenBalances: [{ mint: MINT, owner: WALLET, uiTokenAmount: { amount: "10" } }],
    },
  });
  assert.equal(s.verification.tokensBought, bought);
  assert.equal(s.verification.tokensSold, sold);
  assert.equal(s.leftoverTokens, 10n);
  assert.ok(s.verification.warnings.some((w) => /mismatch/i.test(w)));
});

test("ATA rent is not a trading fill", () => {
  const s = settlementFromMeta({
    signature: "RentSig",
    wallet: WALLET,
    mint: MINT,
    decimals: 6,
    accountKeys: [WALLET],
    meta: {
      fee: 5000,
      err: null,
      preBalances: [10_000_000],
      // native dropped by fee + 1 ATA rent (opened, not closed)
      postBalances: [10_000_000 - 5000 - 2_039_280],
      preTokenBalances: [],
      postTokenBalances: [{ mint: MINT, owner: WALLET, uiTokenAmount: { amount: "0" } }],
    },
  });
  assert.equal(s.verification.rent, 2_039_280n);
  // execution PnL does not treat rent as "sold 0.002 SOL"
  assert.equal(s.verification.solReceived, 0n);
});

test("wrap is not double-counted as a buy", () => {
  const wrap = 600_000n;
  const r = foldTransfersWithAtas(
    [
      { kind: "system", source: WALLET, destination: WSOL_ATA, amount: wrap },
      { kind: "spl", mint: WSOL, source: WSOL_ATA, destination: BUY_VAULT, amount: wrap },
      { kind: "spl", mint: MINT, source: BUY_VAULT, destination: TOKEN_ATA, amount: 50n },
    ],
    WALLET,
    MINT,
    TOKEN_ATA,
    WSOL_ATA,
  );
  assert.equal(r.wrap, wrap);
  assert.equal(r.wsolOut, wrap);
  assert.equal(r.tokensIn, 50n);
});

test("DEX fee recipient is not sell proceeds", () => {
  const r = foldTransfersWithAtas(
    [
      { kind: "system", source: WALLET, destination: FEE_ACCT, amount: 9_000n },
      { kind: "spl", mint: WSOL, source: WSOL_ATA, destination: BUY_VAULT, amount: 100_000n },
      { kind: "spl", mint: WSOL, source: SELL_VAULT, destination: WSOL_ATA, amount: 110_000n },
    ],
    WALLET,
    MINT,
    TOKEN_ATA,
    WSOL_ATA,
  );
  assert.equal(r.dexFee, 9_000n);
  assert.equal(r.wsolIn, 110_000n);
  assert.equal(r.wsolOut, 100_000n);
});

test("parsed transferChecked / system transfer decode", () => {
  const x = parsedIxsToTransfers([
    {
      parsed: {
        type: "transfer",
        info: { source: WALLET, destination: WSOL_ATA, lamports: 123 },
      },
    },
    {
      parsed: {
        type: "transferChecked",
        info: {
          source: TOKEN_ATA,
          destination: SELL_VAULT,
          mint: MINT,
          tokenAmount: { amount: "99" },
        },
      },
    },
  ]);
  assert.equal(x[0]!.kind, "system");
  assert.equal(x[0]!.amount, 123n);
  assert.equal(x[1]!.kind, "spl");
  assert.equal(x[1]!.amount, 99n);
  assert.equal(x[1]!.mint, MINT);
});

test("priority fee is split out of meta.fee, not subtracted twice", () => {
  const s = settlementFromMeta({
    signature: "FeeSig",
    wallet: WALLET,
    mint: MINT,
    decimals: 6,
    accountKeys: [WALLET],
    tokenAta: TOKEN_ATA,
    wsolAta: WSOL_ATA,
    transfers: [
      { kind: "spl", mint: WSOL, source: WSOL_ATA, destination: BUY_VAULT, amount: 1_000_000n },
      { kind: "spl", mint: WSOL, source: SELL_VAULT, destination: WSOL_ATA, amount: 1_100_000n },
      { kind: "spl", mint: MINT, source: BUY_VAULT, destination: TOKEN_ATA, amount: 10n },
      { kind: "spl", mint: MINT, source: TOKEN_ATA, destination: SELL_VAULT, amount: 10n },
    ],
    meta: {
      fee: 15_000, // 5000 sig + 10000 priority
      err: null,
      preBalances: [5_000_000],
      postBalances: [5_085_000],
    },
  });
  assert.equal(s.verification.signatureFee, 5_000n);
  assert.equal(s.verification.priorityFee, 10_000n);
  assert.equal(s.verification.networkFee, 15_000n);
  // execution = 1.1m - 1.0m - 15k (priority already inside network)
  assert.equal(s.verification.executionPnl, 85_000n);
});
