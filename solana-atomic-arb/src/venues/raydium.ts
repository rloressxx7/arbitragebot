/**
 * Raydium CPMM / AMM / CLMM — official pool API + CPMM math + Trade API ixs.
 * Other bots arb Raydium↔Meteora/PumpSwap; we were blind to Raydium.
 */
import {
  PublicKey,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import { WSOL_MINT } from "../constants.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { PoolRef, Quote, TokenMeta } from "../types.js";
import {
  cpmmBuyBaseForQuote,
  cpmmSellBaseForQuote,
  priceImpactBps,
} from "../math/cpmm.js";
import { safeFeeBps } from "../math/fees.js";

const WSOL = WSOL_MINT.toBase58();
const API = "https://api-v3.raydium.io";
const TX_API = "https://transaction-v1.raydium.io";

export function quoteRaydiumBuy(solIn: bigint, pool: PoolRef): Quote {
  const fee = safeFeeBps(pool.feeBps || 25);
  const r = cpmmBuyBaseForQuote(solIn, pool.quoteReserve, pool.baseReserve, fee);
  return {
    venue: "raydium",
    side: "buy",
    amountIn: solIn,
    amountOut: r.baseOut,
    venueFeeLamports: r.feePaid,
    priceImpactBps: priceImpactBps(solIn, pool.quoteReserve),
  };
}

export function quoteRaydiumSell(tokensIn: bigint, pool: PoolRef): Quote {
  const fee = safeFeeBps(pool.feeBps || 25);
  const r = cpmmSellBaseForQuote(
    tokensIn,
    pool.quoteReserve,
    pool.baseReserve,
    fee,
  );
  return {
    venue: "raydium",
    side: "sell",
    amountIn: tokensIn,
    amountOut: r.quoteOut,
    venueFeeLamports: r.feePaid,
    priceImpactBps: priceImpactBps(tokensIn, pool.baseReserve),
  };
}

export async function fetchRaydiumPoolForMint(mint: string): Promise<PoolRef | null> {
  const url =
    `${API}/pools/info/mint?mint1=${mint}&mint2=${WSOL}` +
    `&poolType=all&poolSortField=liquidity&sortType=desc&pageSize=5&page=1`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8_000),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      data?: { data?: Array<Record<string, unknown>> };
    };
    const rows = json.data?.data ?? [];
    for (const p of rows) {
      const id = String(p.id ?? p.poolId ?? "");
      if (!id) continue;
      const mintA = String(
        (p.mintA as { address?: string } | undefined)?.address ?? p.mintA ?? "",
      );
      const mintB = String(
        (p.mintB as { address?: string } | undefined)?.address ?? p.mintB ?? "",
      );
      if (!((mintA === mint && mintB === WSOL) || (mintB === mint && mintA === WSOL))) {
        continue;
      }
      const tvl = Number(p.tvl ?? p.tvlUsd ?? 0);
      // tvl is USD; rough SOL = tvl/150. Prefer mintAmountB if SOL side.
      const solAmt = Number(
        mintB === WSOL
          ? (p.mintAmountB ?? 0)
          : mintA === WSOL
            ? (p.mintAmountA ?? 0)
            : tvl / 150,
      );
      const liqSol = solAmt > 0 ? solAmt : tvl / 150;
      if (liqSol < 0.05) continue;
      const feeRate = Number(p.feeRate ?? 0.0025);
      return {
        venue: "raydium",
        address: new PublicKey(id),
        mint: new PublicKey(mint),
        quoteMint: WSOL_MINT,
        quoteReserve: BigInt(Math.max(1, Math.floor(liqSol * 1e9))),
        baseReserve: 1_000_000_000_000n,
        feeBps: Math.max(1, Math.round(feeRate * 10_000)),
        extra: { raydium: true, type: p.type ?? p.poolType },
      };
    }
  } catch (e) {
    log.debug("raydium pool fetch failed", String(e).slice(0, 120));
  }
  return null;
}

/** Official Raydium Trade API — swap ixs only (we wrap/ATA ourselves). */
export async function buildRaydiumSwapIxs(args: {
  user: PublicKey;
  token: TokenMeta;
  amountIn: bigint;
  minOut: bigint;
  sellingMint: boolean;
}): Promise<TransactionInstruction[]> {
  const inputMint = args.sellingMint ? args.token.mint.toBase58() : WSOL;
  const outputMint = args.sellingMint ? WSOL : args.token.mint.toBase58();
  const computeUrl = `${TX_API}/compute/swap-base-in?inputMint=${inputMint}&outputMint=${outputMint}&amount=${args.amountIn.toString()}&slippageBps=${config.slippageBps}&txVersion=V0`;
  const cRes = await fetch(computeUrl, {
    signal: AbortSignal.timeout(8_000),
    headers: { accept: "application/json" },
  });
  if (!cRes.ok) throw new Error(`raydium compute ${cRes.status}`);
  const compute = (await cRes.json()) as {
    success?: boolean;
    data?: unknown;
    id?: string;
    msg?: string;
  };
  if (compute.success === false) throw new Error(`raydium compute failed ${compute.msg ?? ""}`);

  // Full compute body. data-only + wrapSol:false → REQ_INPUT_ACCOUT_ERROR / empty.
  const tRes = await fetch(`${TX_API}/transaction/swap-base-in`, {
    method: "POST",
    signal: AbortSignal.timeout(8_000),
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      computeUnitPriceMicroLamports: "1",
      swapResponse: compute,
      txVersion: "V0",
      wallet: args.user.toBase58(),
      wrapSol: true,
      unwrapSol: false,
    }),
  });
  if (!tRes.ok) throw new Error(`raydium tx ${tRes.status}`);
  const tj = (await tRes.json()) as {
    data?: Array<{ transaction?: string } | string>;
    success?: boolean;
    msg?: string;
    transaction?: string;
  };
  if (tj.success === false) throw new Error(`raydium tx ${tj.msg ?? "fail"}`);
  const b64 =
    (typeof tj.data?.[0] === "string" ? tj.data[0] : tj.data?.[0]?.transaction) ??
    tj.transaction;
  if (!b64) throw new Error(`raydium tx empty ${tj.msg ?? ""}`);
  const raw = Buffer.from(b64, "base64");
  const vtx = VersionedTransaction.deserialize(raw);
  // Versioned message → we need compiled ixs. Use decompile if ALTs present is hard.
  // Trade API V0 without wrap still has swap program ixs we can read via static keys.
  const msg = vtx.message;
  const keys = msg.staticAccountKeys;
  const compiled =
    "compiledInstructions" in msg
      ? msg.compiledInstructions
      : (
          msg as unknown as {
            compiledInstructions: Array<{
              programIdIndex: number;
              accountKeyIndexes: number[];
              data: Uint8Array;
            }>;
          }
        ).compiledInstructions;
  const ixs: TransactionInstruction[] = [];
  for (const ix of compiled) {
    const programId = keys[ix.programIdIndex];
    if (!programId) continue;
    const accs = ix.accountKeyIndexes.map((i) => ({
      pubkey: keys[i]!,
      isSigner: msg.isAccountSigner(i),
      isWritable: msg.isAccountWritable(i),
    }));
    ixs.push(
      new TransactionInstruction({
        programId,
        keys: accs,
        data: Buffer.from(ix.data),
      }),
    );
  }
  if (!ixs.length) throw new Error("raydium no ixs");
  return ixs;
}
