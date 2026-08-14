import {
  Keypair,
  PublicKey,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { config, sol } from "../config.js";
import { log } from "../logger.js";
import type { ArbOpportunity, VenueId } from "../types.js";
import { WSOL_MINT } from "../constants.js";
import { sendJitoBundleMany } from "./jito.js";

const QUOTE_URLS = [
  "https://lite-api.jup.ag/swap/v1/quote",
  "https://api.jup.ag/swap/v1/quote",
];
const SWAP_URLS = [
  "https://lite-api.jup.ag/swap/v1/swap",
  "https://api.jup.ag/swap/v1/swap",
];

/** Jupiter dexes= labels (from /swap/v1/program-id-to-label). */
const DEX_ALIASES: Record<VenueId, string[]> = {
  pumpfun: ["Pump.fun"],
  pumpswap: ["Pump.fun Amm"],
  "meteora-dlmm": ["Meteora DLMM"],
  "meteora-damm-v2": ["Meteora DAMM v2"],
  raydium: ["Raydium", "Raydium CLMM", "Raydium CP"],
};

export interface JupQuote {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
  routePlan?: { swapInfo?: { label?: string; ammKey?: string } }[];
  error?: string;
  errorCode?: string;
  raw: unknown;
}

export interface JupVerify {
  ok: boolean;
  reason?: string;
  buy?: JupQuote;
  sell?: JupQuote;
  jupOut?: bigint;
  net?: bigint;
}

function headers(): Record<string, string> {
  const h: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  const key = process.env.JUPITER_API_KEY?.trim();
  if (key) h["x-api-key"] = key;
  return h;
}

async function getJson(
  url: string,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  try {
    const res = await fetch(url, {
      headers: headers(),
      signal: AbortSignal.timeout(8_000),
    });
    const json = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    return { status: res.status, json };
  } catch {
    return { status: 0, json: null };
  }
}

async function postJson(url: string, body: unknown): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      log.debug("jup POST", { url: url.slice(0, 60), status: res.status });
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

export async function jupQuote(args: {
  inputMint: string;
  outputMint: string;
  amount: bigint;
  slippageBps: number;
  dex?: VenueId;
}): Promise<JupQuote | null> {
  const aliases = args.dex ? DEX_ALIASES[args.dex] : [""];
  const attempts: { dexes?: string; onlyDirect: boolean }[] = [];
  for (const label of aliases) {
    attempts.push({ dexes: label || undefined, onlyDirect: true });
    attempts.push({ dexes: label || undefined, onlyDirect: false });
  }

  let lastErr = "";
  for (const attempt of attempts) {
    const qs = new URLSearchParams({
      inputMint: args.inputMint,
      outputMint: args.outputMint,
      amount: args.amount.toString(),
      slippageBps: String(args.slippageBps),
      swapMode: "ExactIn",
      onlyDirectRoutes: attempt.onlyDirect ? "true" : "false",
      maxAccounts: "64",
    });
    if (attempt.dexes) qs.set("dexes", attempt.dexes);

    for (const base of QUOTE_URLS) {
      const { json } = await getJson(`${base}?${qs}`);
      if (!json) continue;
      if (json.error || json.errorCode || !json.outAmount) {
        lastErr = String(json.errorCode || json.error || "no outAmount");
        continue;
      }
      return { ...(json as unknown as JupQuote), raw: json };
    }
  }
  if (lastErr) {
    log.debug("jup quote empty", {
      dex: args.dex,
      err: lastErr,
      amount: args.amount.toString(),
    });
  }
  return null;
}

async function jupSwapTx(
  quote: JupQuote,
  user: PublicKey,
): Promise<VersionedTransaction | null> {
  const body = {
    quoteResponse: quote.raw,
    userPublicKey: user.toBase58(),
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    skipUserAccountsRpcCalls: false,
    prioritizationFeeLamports: 50_000,
  };
  for (const url of SWAP_URLS) {
    const json = (await postJson(url, body)) as {
      swapTransaction?: string;
      error?: string;
    } | null;
    if (!json?.swapTransaction) continue;
    try {
      const raw = Buffer.from(json.swapTransaction, "base64");
      return VersionedTransaction.deserialize(raw);
    } catch (e) {
      log.debug("jup tx decode failed", String(e));
    }
  }
  return null;
}

/** Quote both legs. Does not send. Trust this over DexScreener. */
export async function verifyJupiterArb(
  opp: ArbOpportunity,
): Promise<JupVerify> {
  const mint = opp.mint.toBase58();
  const wsol = WSOL_MINT.toBase58();

  const buyQ = await jupQuote({
    inputMint: wsol,
    outputMint: mint,
    amount: opp.solIn,
    slippageBps: Math.max(config.slippageBps, 80),
    dex: opp.buy.venue,
  });
  if (!buyQ) {
    return {
      ok: false,
      reason: `jupiter buy quote failed (${opp.buy.venue} not routed)`,
    };
  }

  const tokens = BigInt(buyQ.outAmount);
  if (tokens <= 0n) return { ok: false, reason: "jupiter buy out=0" };

  const sellQ = await jupQuote({
    inputMint: mint,
    outputMint: wsol,
    amount: tokens,
    slippageBps: Math.max(config.slippageBps, 80),
    dex: opp.sell.venue,
  });
  if (!sellQ) {
    return {
      ok: false,
      reason: `jupiter sell quote failed (${opp.sell.venue} not indexed — long-tail DLMM often missing)`,
      buy: buyQ,
    };
  }

  const jupOut = BigInt(sellQ.outAmount);
  const floor = opp.solIn + config.minProfitLamports;
  if (jupOut < floor) {
    return {
      ok: false,
      reason: `jupiter no edge out=${sol(jupOut)} in=${sol(opp.solIn)} (DexScreener stale)`,
      buy: buyQ,
      sell: sellQ,
      jupOut,
      net: jupOut - opp.solIn,
    };
  }

  return {
    ok: true,
    buy: buyQ,
    sell: sellQ,
    jupOut,
    net: jupOut - opp.solIn,
  };
}

/**
 * Two Jupiter-built transactions (buy cheap, sell expensive) as a Jito
 * bundle. No getMultiple / no ALT fetch — Jupiter serializes ALTs.
 */
export async function executeJupiterBundle(args: {
  signer: Keypair;
  opp: ArbOpportunity;
  verified?: JupVerify;
}): Promise<{ ok: boolean; id?: string; jupOut?: bigint; reason?: string }> {
  const user = args.signer.publicKey;
  const verified = args.verified ?? (await verifyJupiterArb(args.opp));
  if (!verified.ok || !verified.buy || !verified.sell || !verified.jupOut) {
    return { ok: false, reason: verified.reason ?? "jupiter verify failed" };
  }

  log.profit(
    `JUPITER QUOTE ${args.opp.symbol}  ` +
      `${verified.buy.routePlan?.[0]?.swapInfo?.label ?? args.opp.buy.venue} → ` +
      `${verified.sell.routePlan?.[0]?.swapInfo?.label ?? args.opp.sell.venue}  ` +
      `in ${sol(args.opp.solIn)}  out ${sol(verified.jupOut)}  NET ${sol(verified.net ?? 0n)}`,
  );

  const buyTx = await jupSwapTx(verified.buy, user);
  const sellTx = await jupSwapTx(verified.sell, user);
  if (!buyTx || !sellTx) {
    return { ok: false, reason: "jupiter /swap did not return a tx", jupOut: verified.jupOut };
  }

  buyTx.sign([args.signer]);
  sellTx.sign([args.signer]);

  if (config.dryRun) {
    return { ok: false, reason: "DRY_RUN", jupOut: verified.jupOut };
  }

  const id = await sendJitoBundleMany([buyTx, sellTx]);
  if (!id) return { ok: false, reason: "jito bundle rejected", jupOut: verified.jupOut };
  return { ok: true, id, jupOut: verified.jupOut };
}

export function encodeTx(tx: VersionedTransaction): string {
  return bs58.encode(tx.serialize());
}
