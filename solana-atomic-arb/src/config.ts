import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { PublicKey } from "@solana/web3.js";
import { ATA_RENT_LAMPORTS, LAMPORTS_PER_SOL } from "./constants.js";

dotenv.config();

function env(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}

function envBool(name: string, fallback: boolean): boolean {
  const v = env(name);
  if (!v) return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function envInt(name: string, fallback: number): number {
  const v = env(name);
  if (!v) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${name}: ${v}`);
  return n;
}

function envBig(name: string, fallback: bigint): bigint {
  const v = env(name);
  if (!v) return fallback;
  try {
    return BigInt(v);
  } catch {
    throw new Error(`Invalid bigint for ${name}: ${v}`);
  }
}

function envSol(name: string, fallbackSol: number): bigint {
  const v = env(name);
  const solAmt = v ? Number(v) : fallbackSol;
  if (!Number.isFinite(solAmt) || solAmt < 0) {
    throw new Error(`Invalid SOL amount for ${name}`);
  }
  return BigInt(Math.round(solAmt * Number(LAMPORTS_PER_SOL)));
}

function envKeys(name: string): PublicKey[] {
  const v = env(name);
  if (!v) return [];
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => new PublicKey(s));
}

const argv = process.argv.slice(2);
const LIVE_FLAG = argv.includes("--live");
const SCAN_ONLY = argv.includes("--scan-only");

export const config = {
  rpcUrl: env("RPC_URL", "https://api.mainnet-beta.solana.com"),
  rpcWssUrl: env("RPC_WSS_URL") || undefined,
  sendRpcUrl: env("SEND_RPC_URL") || undefined,

  privateKey: env("PRIVATE_KEY") || undefined,
  keypairPath: env("KEYPAIR_PATH") || undefined,

  dryRun: SCAN_ONLY ? true : LIVE_FLAG ? false : envBool("DRY_RUN", true),
  scanOnly: SCAN_ONLY,

  minProfitLamports: envBig("MIN_PROFIT_LAMPORTS", 50_000n),
  /**
   * Temporary: send if live NET is only slightly red (fees / dust).
   * 40_000 = 0.00004 SOL. Dex 8% holes still skipped.
   */
  allowFeeLossLamports: envBig("ALLOW_FEE_LOSS_LAMPORTS", 0n),
  /** 0 = never send a live-red trade. Guaranteed profit only. */
  allowFeeLossBps: envInt("ALLOW_FEE_LOSS_BPS", 0),
  maxSolPerTrade: envSol("MAX_SOL_PER_TRADE", 0.2),
  minWalletSol: envSol("MIN_WALLET_SOL", 0.03),
  minPoolSol: envSol("MIN_POOL_SOL", 0.05),
  maxPoolFraction: Number(env("MAX_POOL_FRACTION", "0.08")),

  feeSafetyBps: envInt("FEE_SAFETY_BPS", 15),
  /**
   * Stream mid-price fee haircut. Python scanner used 1.0%.
   * 50 bps = 0.5%. Take a stream pair only if (max-min)/min > this.
   */
  streamFeeBps: envInt("STREAM_FEE_BPS", 50),
  /** On-chain min_out clamp. 50 bps = 0.5% — matches STREAM_FEE. */
  slippageBps: envInt("SLIPPAGE_BPS", 50),
  /** Extra pessimistic Pump protocol/affiliate/buyback (reference tx ~80 bps). */
  pumpExtraFeeBps: envInt("PUMP_EXTRA_FEE_BPS", 80),
  quoteMaxAgeMs: envInt("QUOTE_MAX_AGE_MS", 4_000),
  absurdSpreadBps: envInt("ABSURD_SPREAD_BPS", 2_500),

  cuMargin: Number(env("CU_MARGIN", "1.15")),
  maxPriorityMicroLamports: envInt("MAX_PRIORITY_MICROLAMPORTS", 50_000),
  minPriorityMicroLamports: envInt("MIN_PRIORITY_MICROLAMPORTS", 1),
  priorityFeeProfitBps: envInt("PRIORITY_FEE_PROFIT_BPS", 2_000),

  jitoEnabled: envBool("JITO_ENABLED", false),
  jitoTipLamports: process.env.JITO_TIP_SOL
    ? envSol("JITO_TIP_SOL", 0.00001)
    : envBig("JITO_TIP_LAMPORTS", 10_000n),
  jitoMinProfitForTip: envBig("JITO_MIN_PROFIT_FOR_TIP", 300_000n),
  jitoBlockEngine: env(
    "JITO_BLOCK_ENGINE",
    "https://frankfurt.block-engine.jito.wtf",
  ),
  jitoUuid: env("JITO_UUID") || undefined,

  profitGuardProgramId: env("PROFIT_GUARD_PROGRAM_ID")
    ? new PublicKey(env("PROFIT_GUARD_PROGRAM_ID"))
    : undefined,

  watchMints: envKeys("WATCH_MINTS"),
  blacklist: new Set(envKeys("BLACKLIST_MINTS").map((k) => k.toBase58())),

  discover: envBool("DISCOVER", true),
  discoverIntervalMs: envInt("DISCOVER_INTERVAL_MS", 12_000),
  scanIntervalMs: envInt("SCAN_INTERVAL_MS", 500),
  maxMints: envInt("MAX_MINTS", 160),
  /** Official SDKs are the ONLY send path. pumpapi is stream/data only. */
  execBackend: "sdk",
  jupiterSoftGate: envBool("JUPITER_SOFT_GATE", true),
  /** Kept for banner; execution never uses pumpapi. */
  pumpapiFallback: false,

  skipTransferFeeMints: envBool("SKIP_TRANSFER_FEE_MINTS", true),
  logFile: env("LOG_FILE") || undefined,

  /** Don't execute against a pool thinner than this (DLMM bins are even thinner). */
  minExecPoolSol: envSol("MIN_EXEC_POOL_SOL", 0.3),
};

/** Set false by tuneForWallet when the wallet cannot clear 2 ATA rents + a trade. */
export let executeArmed = true;

export function assertConfig() {
  if (!config.privateKey && !config.keypairPath) {
    const defaultId = path.join(
      process.env.HOME ?? "",
      ".config/solana/id.json",
    );
    if (fs.existsSync(defaultId)) {
      config.keypairPath = defaultId;
    } else {
      throw new Error(
        "Set PRIVATE_KEY (base58) or KEYPAIR_PATH in .env — no wallet found.",
      );
    }
  }
  if (config.maxSolPerTrade < 10_000n) {
    throw new Error("MAX_SOL_PER_TRADE is too small");
  }
  if (config.minProfitLamports < 1n) {
    throw new Error("MIN_PROFIT_LAMPORTS must be >= 1");
  }
  // Old zips left MIN_POOL=1.5 / MAX_MINTS=12 / MIN_EXEC=3 in .env and
  // silently watched 0 pairs. Clamp so a leftover .env cannot mute discovery.
  if (config.minPoolSol > 200_000_000n) {
    // eslint-disable-next-line no-console
    console.warn(
      `\n  ⚠  MIN_POOL_SOL was ${sol(config.minPoolSol)} — that watches almost nothing.\n` +
        `     Clamping to 0.05 SOL for screening.\n`,
    );
    config.minPoolSol = 50_000_000n;
  }
  if (config.minExecPoolSol > 500_000_000n) {
    // eslint-disable-next-line no-console
    console.warn(
      `\n  ⚠  MIN_EXEC_POOL_SOL was ${sol(config.minExecPoolSol)} — clamping to 0.15 SOL.\n`,
    );
    config.minExecPoolSol = 150_000_000n;
  }
  if (config.maxMints < 80) {
    // eslint-disable-next-line no-console
    console.warn(`\n  ⚠  MAX_MINTS=${config.maxMints} is tiny — raising to 160.\n`);
    config.maxMints = 160;
  }
  if (config.maxSolPerTrade > 0n) {
    const needBps = Number(
      (config.minProfitLamports * 10_000n) / config.maxSolPerTrade,
    );
    if (needBps >= 500) {
      // eslint-disable-next-line no-console
      console.warn(
        `\n  ⚠  MIN_PROFIT=${sol(config.minProfitLamports)} SOL on a ` +
          `${sol(config.maxSolPerTrade)} SOL max trade = ${needBps} bps ` +
          `(${(needBps / 100).toFixed(1)}%) edge required.\n` +
          `     Real arb after fees is usually 0.2–1.5%. This setting will match almost nothing.\n` +
          `     Fix: MIN_PROFIT_LAMPORTS=20000 and MAX_SOL_PER_TRADE=0.05 (or higher).\n`,
      );
    }
  }
  const rpc = config.rpcUrl;
  if (
    rpc.includes("api.mainnet-beta.solana.com") ||
    rpc.includes("api.devnet.solana.com")
  ) {
    // eslint-disable-next-line no-console
    console.warn(
      "\n  ⚠  You are on the public Solana RPC. It rate-limits (429) instantly.\n" +
        "     Arb will not see live pools. Use Helius / Triton / QuickNode / your own validator.\n",
    );
  }
}

export function tuneForWallet(lamports: bigint) {
  const before = {
    minProfit: config.minProfitLamports,
    maxTrade: config.maxSolPerTrade,
    minWallet: config.minWalletSol,
    minPool: config.minPoolSol,
  };

  // 2 ATA rents must sit in the wallet DURING the tx (they return if closed).
  const ataPeak = ATA_RENT_LAMPORTS * 2n;
  const feePad = 150_000n;
  const reserve = 800_000n;

  if (lamports <= ataPeak + feePad + 200_000n) {
    executeArmed = false;
    // eslint-disable-next-line no-console
    console.warn(
      `\n  ⚠  Wallet ${sol(lamports)} SOL cannot open 2 ATAs (~${sol(ataPeak)}) plus a trade.\n` +
        `     LIVE sends are DISARMED. Deposit at least 0.02 SOL (0.05+ is realistic).\n` +
        `     Scanning still runs so you can see real mid-price spreads.\n`,
    );
    return;
  }

  if (config.minWalletSol > lamports / 3n) {
    config.minWalletSol = lamports / 3n;
    if (config.minWalletSol < 500_000n) config.minWalletSol = 500_000n;
    if (config.minWalletSol > reserve) config.minWalletSol = reserve;
  }

  const room = lamports - ataPeak - feePad;
  if (room > 0n && config.maxSolPerTrade > room) config.maxSolPerTrade = room;
  if (config.maxSolPerTrade < 300_000n && room >= 300_000n) {
    config.maxSolPerTrade = room > 2_000_000n ? 2_000_000n : room;
  }

  // ATA rent returns if the same tx closes the accounts. Do NOT treat it
  // as a fee that must be beaten by a 2% edge — that silently disarmed
  // a 0.005 SOL wallet that CAN fund a 0.001 trade.
  executeArmed = room >= 200_000n;

  // If user demanded more profit than the whole trade (or > 3%), ignore it.
  const maxSensible = (config.maxSolPerTrade * 80n) / 10_000n; // 0.8%
  const floor = 2_000n;
  if (
    config.minProfitLamports >= config.maxSolPerTrade ||
    config.minProfitLamports > maxSensible
  ) {
    config.minProfitLamports = maxSensible > floor ? maxSensible : floor;
  }

  // Tiny trades don't need 1.5 SOL of pool liquidity to even look.
  if (config.maxSolPerTrade < 20_000_000n && config.minPoolSol > 80_000_000n) {
    config.minPoolSol = 50_000_000n;
  }
  if (config.minExecPoolSol < 80_000_000n) {
    config.minExecPoolSol = 80_000_000n;
  }

  if (
    before.minProfit !== config.minProfitLamports ||
    before.maxTrade !== config.maxSolPerTrade ||
    before.minWallet !== config.minWalletSol
  ) {
    // eslint-disable-next-line no-console
    console.log(
      `\n  ✓  Wallet-aware limits applied (you have ${sol(lamports)} SOL):\n` +
        `     MAX_SOL_PER_TRADE   ${sol(before.maxTrade)}  →  ${sol(config.maxSolPerTrade)}\n` +
        `     MIN_PROFIT          ${sol(before.minProfit)}  →  ${sol(config.minProfitLamports)}\n` +
        `     MIN_WALLET          ${sol(before.minWallet)}  →  ${sol(config.minWalletSol)}\n` +
        `     MIN_POOL            ${sol(before.minPool)}  →  ${sol(config.minPoolSol)}\n`,
    );
  }
}

/** Max red NET we still send: max(fixed lamports, bps of this trade). */
export function feeLossCap(solIn: bigint): bigint {
  const pct = (solIn * BigInt(config.allowFeeLossBps)) / 10_000n;
  return pct > config.allowFeeLossLamports ? pct : config.allowFeeLossLamports;
}

export function sol(lamports: bigint): string {
  const neg = lamports < 0n;
  const v = neg ? -lamports : lamports;
  const whole = v / LAMPORTS_PER_SOL;
  const frac = (v % LAMPORTS_PER_SOL).toString().padStart(9, "0").replace(/0+$/, "");
  const s = frac.length ? `${whole}.${frac}` : `${whole}`;
  return neg ? `-${s}` : s;
}
