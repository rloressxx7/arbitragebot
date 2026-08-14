import { Connection, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import BN from "bn.js";
import {
  METEORA_DAMM_V2_API,
  METEORA_DAMM_V2_PROGRAM_ID,
  METEORA_DLMM_API,
  METEORA_DLMM_PROGRAM_ID,
  WSOL_MINT,
} from "../constants.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { PoolRef, Quote, TokenMeta } from "../types.js";
import {
  cpmmBuyBaseForQuote,
  cpmmSellBaseForQuote,
  priceImpactBps,
} from "../math/cpmm.js";
import { safeFeeBps } from "../math/fees.js";
import { parseSplAmount } from "./common.js";
import { isHardBlock, markRpcBlocked } from "../rpc.js";

type DlmmCtor = typeof import("@meteora-ag/dlmm").default;
type CpAmmMod = typeof import("@meteora-ag/cp-amm-sdk");

let dlmmSdk: DlmmCtor | null = null;
let cpAmmSdk: CpAmmMod | null = null;
let sdkTried = false;

type DlmmInst = Awaited<ReturnType<DlmmCtor["create"]>>;
const dlmmCache = new Map<string, { at: number; inst: DlmmInst }>();
const dammStateCache = new Map<string, { at: number; state: unknown }>();

export async function getCachedDlmm(
  connection: Connection,
  address: PublicKey,
): Promise<DlmmInst> {
  await loadSdks();
  if (!dlmmSdk) throw new Error("DLMM SDK missing");
  const k = address.toBase58();
  const hit = dlmmCache.get(k);
  if (hit && Date.now() - hit.at < 2_500) return hit.inst;
  const inst = await dlmmSdk.create(connection, address);
  dlmmCache.set(k, { at: Date.now(), inst });
  return inst;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getDammState(connection: Connection, address: PublicKey): Promise<any> {
  await loadSdks();
  if (!cpAmmSdk) throw new Error("DAMM v2 SDK missing");
  const k = address.toBase58();
  const hit = dammStateCache.get(k);
  if (hit && Date.now() - hit.at < 2_000) return hit.state;
  const amm = new cpAmmSdk.CpAmm(connection);
  const state = await amm.fetchPoolState(address);
  dammStateCache.set(k, { at: Date.now(), state });
  return state;
}

async function loadSdks() {
  if (sdkTried) return;
  sdkTried = true;
  try {
    const m = await import("@meteora-ag/dlmm");
    dlmmSdk = m.default;
  } catch (e) {
    log.warn("Meteora DLMM SDK not available — DLMM execution disabled", String(e));
  }
  try {
    cpAmmSdk = await import("@meteora-ag/cp-amm-sdk");
  } catch (e) {
    log.warn("Meteora DAMM v2 SDK not available — DAMM execution disabled", String(e));
  }
}

export async function ensureMeteoraSdks() {
  await loadSdks();
}

/* -------------------------------------------------------------------------- */
/*  REST discovery                                                             */
/* -------------------------------------------------------------------------- */

interface DlmmApiPair {
  address: string;
  name?: string;
  mint_x: string;
  mint_y: string;
  reserve_x?: string;
  reserve_y?: string;
  reserve_x_amount?: number;
  reserve_y_amount?: number;
  current_price?: number;
  base_fee_percentage?: string | number;
  liquidity?: string;
  token_x_decimal?: number;
  token_y_decimal?: number;
}

interface DammV2ApiPool {
  pool_address?: string;
  address?: string;
  token_a_mint?: string;
  token_b_mint?: string;
  tokenAMint?: string;
  tokenBMint?: string;
  tvl?: number;
  fee_bps?: number;
  base_fee?: number;
}

export async function fetchDlmmPoolsForMint(mint: string): Promise<PoolRef[]> {
  const urls = [
    `${METEORA_DLMM_API}/pair/all_by_groups?page=0&limit=20&search_term=${mint}`,
    `${METEORA_DLMM_API}/pair/all_with_pagination?page=0&limit=20&search_term=${mint}`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) continue;
      const json = (await res.json()) as {
        groups?: { pairs?: DlmmApiPair[] }[];
        pairs?: DlmmApiPair[];
        data?: DlmmApiPair[];
      };
      const pairs: DlmmApiPair[] = [];
      if (Array.isArray(json.pairs)) pairs.push(...json.pairs);
      if (Array.isArray(json.data)) pairs.push(...json.data);
      if (Array.isArray(json.groups)) {
        for (const g of json.groups) {
          if (g.pairs) pairs.push(...g.pairs);
        }
      }
      const out: PoolRef[] = [];
      for (const p of pairs) {
        const ref = dlmmPairToRef(p, mint);
        if (ref) out.push(ref);
      }
      if (out.length) return out;
    } catch {
      /* try next */
    }
  }
  return [];
}

function dlmmPairToRef(p: DlmmApiPair, mint: string): PoolRef | null {
  if (!p.address) return null;
  const x = p.mint_x;
  const y = p.mint_y;
  const wsol = WSOL_MINT.toBase58();
  const mintIsX = x === mint;
  const mintIsY = y === mint;
  const wsolIsX = x === wsol;
  const wsolIsY = y === wsol;
  if (!(mintIsX || mintIsY) || !(wsolIsX || wsolIsY)) return null;

  const rx = BigInt(p.reserve_x ?? Math.floor(p.reserve_x_amount ?? 0));
  const ry = BigInt(p.reserve_y ?? Math.floor(p.reserve_y_amount ?? 0));
  const quoteReserve = wsolIsX ? rx : ry;
  const baseReserve = mintIsX ? rx : ry;
  const feePct = Number(p.base_fee_percentage ?? 0.25);
  const feeBps = Number.isFinite(feePct)
    ? Math.max(1, Math.round(feePct * 100))
    : 25;

  return {
    venue: "meteora-dlmm",
    address: new PublicKey(p.address),
    mint: new PublicKey(mint),
    quoteMint: WSOL_MINT,
    quoteReserve: quoteReserve > 0n ? quoteReserve : 1_000_000_000n,
    baseReserve: baseReserve > 0n ? baseReserve : 1_000_000_000n,
    feeBps,
    extra: {
      mintX: x,
      mintY: y,
      swapForY: mintIsX && wsolIsY ? false : true,
    },
  };
}

export async function fetchDammV2PoolsForMint(mint: string): Promise<PoolRef[]> {
  const urls = [
    `${METEORA_DAMM_V2_API}/pools?page=0&size=20&filter_by=token&token=${mint}`,
    `${METEORA_DAMM_V2_API}/pools?page=1&size=20&token_a=${mint}`,
    `https://damm-api.meteora.ag/pools?address=${mint}`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) continue;
      const json = (await res.json()) as {
        data?: DammV2ApiPool[];
        pools?: DammV2ApiPool[];
      };
      const rows = json.data ?? json.pools ?? (Array.isArray(json) ? json : []);
      const out: PoolRef[] = [];
      for (const p of rows as DammV2ApiPool[]) {
        const addr = p.pool_address || p.address;
        const a = p.token_a_mint || p.tokenAMint;
        const b = p.token_b_mint || p.tokenBMint;
        if (!addr || !a || !b) continue;
        const wsol = WSOL_MINT.toBase58();
        if (!((a === mint && b === wsol) || (b === mint && a === wsol))) continue;
        const feeBps = p.fee_bps ?? Math.round((p.base_fee ?? 0.0025) * 10_000) ?? 25;
        out.push({
          venue: "meteora-damm-v2",
          address: new PublicKey(addr),
          mint: new PublicKey(mint),
          quoteMint: WSOL_MINT,
          quoteReserve: 5_000_000_000n,
          baseReserve: 1_000_000_000_000n,
          feeBps: Number(feeBps) || 25,
          extra: { tokenA: a, tokenB: b },
        });
      }
      if (out.length) return out;
    } catch {
      /* next */
    }
  }
  return [];
}

/** Recent SOL-quoted mints from official Meteora APIs (not DexScreener). */
export async function fetchRecentMeteoraMints(limit = 80): Promise<string[]> {
  const wsol = WSOL_MINT.toBase58();
  const out = new Set<string>();
  const urls = [
    `${METEORA_DLMM_API}/pair/all_with_pagination?page=0&limit=80&sort_key=volume&order_by=desc`,
    `${METEORA_DLMM_API}/pair/all_by_groups?page=0&limit=40`,
    `${METEORA_DAMM_V2_API}/pools?page=0&size=80&order_by=volume_24h&sort=desc`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) continue;
      const json = (await res.json()) as Record<string, unknown>;
      const rows: Array<Record<string, unknown>> = [];
      if (Array.isArray(json.pairs)) rows.push(...(json.pairs as Array<Record<string, unknown>>));
      if (Array.isArray(json.data)) rows.push(...(json.data as Array<Record<string, unknown>>));
      if (Array.isArray(json.pools)) rows.push(...(json.pools as Array<Record<string, unknown>>));
      if (Array.isArray(json.groups)) {
        for (const g of json.groups as { pairs?: Array<Record<string, unknown>> }[]) {
          if (g.pairs) rows.push(...g.pairs);
        }
      }
      for (const p of rows) {
        const x = String(p.mint_x ?? p.token_a_mint ?? p.tokenAMint ?? "");
        const y = String(p.mint_y ?? p.token_b_mint ?? p.tokenBMint ?? "");
        if (x === wsol && y && y !== wsol) out.add(y);
        if (y === wsol && x && x !== wsol) out.add(x);
        if (out.size >= limit) break;
      }
    } catch {
      /* next */
    }
  }
  return [...out];
}

/* -------------------------------------------------------------------------- */
/*  On-chain refresh (vault balances for DAMM, SDK quote for DLMM)             */
/* -------------------------------------------------------------------------- */

export async function refreshDammV2Reserves(
  connection: Connection,
  pool: PoolRef,
): Promise<PoolRef> {
  await loadSdks();
  if (!cpAmmSdk) return pool;
  try {
    const state = await getDammState(connection, pool.address);
    const vaultA = await connection.getAccountInfo(state.tokenAVault, "processed");
    const vaultB = await connection.getAccountInfo(state.tokenBVault, "processed");
    if (!vaultA || !vaultB) return pool;
    const amtA = parseSplAmount(vaultA.data);
    const amtB = parseSplAmount(vaultB.data);
    const tokenA = new PublicKey(state.tokenAMint);
    const tokenB = new PublicKey(state.tokenBMint);
    const mint = pool.mint;
    let quoteReserve: bigint;
    let baseReserve: bigint;
    if (tokenA.equals(WSOL_MINT) && tokenB.equals(mint)) {
      quoteReserve = amtA;
      baseReserve = amtB;
    } else if (tokenB.equals(WSOL_MINT) && tokenA.equals(mint)) {
      quoteReserve = amtB;
      baseReserve = amtA;
    } else {
      return pool;
    }
    return {
      ...pool,
      quoteReserve,
      baseReserve,
      extra: {
        ...pool.extra,
        state,
        tokenAVault: state.tokenAVault,
        tokenBVault: state.tokenBVault,
        tokenAMint: tokenA,
        tokenBMint: tokenB,
      },
    };
  } catch (e) {
    log.debug("damm v2 refresh failed", String(e));
    return pool;
  }
}

export function quoteMeteoraBuy(solIn: bigint, pool: PoolRef): Quote {
  const fee = safeFeeBps(pool.feeBps);
  const r = cpmmBuyBaseForQuote(solIn, pool.quoteReserve, pool.baseReserve, fee);
  return {
    venue: pool.venue,
    side: "buy",
    amountIn: solIn,
    amountOut: r.baseOut,
    venueFeeLamports: r.feePaid,
    priceImpactBps: priceImpactBps(solIn, pool.quoteReserve),
  };
}

export function quoteMeteoraSell(tokensIn: bigint, pool: PoolRef): Quote {
  const fee = safeFeeBps(pool.feeBps);
  const r = cpmmSellBaseForQuote(
    tokensIn,
    pool.quoteReserve,
    pool.baseReserve,
    fee,
  );
  return {
    venue: pool.venue,
    side: "sell",
    amountIn: tokensIn,
    amountOut: r.quoteOut,
    venueFeeLamports: r.feePaid,
    priceImpactBps: priceImpactBps(tokensIn, pool.baseReserve),
  };
}

/**
 * More accurate DLMM quote via the official SDK (bin-aware). Falls back to
 * the CPMM approximation if the SDK call fails — the execution path still
 * uses the SDK, and simulation is the final gate.
 */
export async function quoteDlmmAccurate(
  connection: Connection,
  pool: PoolRef,
  amountIn: bigint,
  swapForY: boolean,
): Promise<Quote | null> {
  await loadSdks();
  if (!dlmmSdk) return null;
  try {
    const dlmm = await getCachedDlmm(connection, pool.address);
    const binArrays = await dlmm.getBinArrayForSwap(swapForY);
    const q = dlmm.swapQuote(
      new BN(amountIn.toString()),
      swapForY,
      new BN(config.slippageBps),
      binArrays,
    );
    const out = BigInt(q.outAmount.toString());
    const fee = BigInt((q.fee ?? new BN(0)).toString());
    return {
      venue: "meteora-dlmm",
      side: swapForY ? "sell" : "buy",
      amountIn,
      amountOut: out,
      venueFeeLamports: fee,
      priceImpactBps: Number(q.priceImpact ?? 0),
      meta: { binArraysPubkey: q.binArraysPubkey, minOut: q.minOutAmount },
    };
  } catch (e) {
    if (isHardBlock(e)) markRpcBlocked("dlmm quote 403");
    log.debug("dlmm accurate quote failed", String(e));
    return null;
  }
}

/** Official DLMM quote. swapForY = inToken.equals(tokenX). */
export async function quoteDlmmLive(
  connection: Connection,
  pool: PoolRef,
  amountIn: bigint,
  sellingMint: boolean,
): Promise<{ out: bigint; minOut: bigint; swapForY: boolean } | null> {
  await loadSdks();
  if (!dlmmSdk || amountIn <= 0n) return null;
  try {
    const dlmm = await getCachedDlmm(connection, pool.address);
    const mintX = new PublicKey(dlmm.tokenX.publicKey);
    const inToken = sellingMint ? pool.mint : WSOL_MINT;
    const swapForY = inToken.equals(mintX);
    const binArrays = await dlmm.getBinArrayForSwap(swapForY);
    const q = dlmm.swapQuote(
      new BN(amountIn.toString()),
      swapForY,
      new BN(config.slippageBps),
      binArrays,
    );
    const out = BigInt(q.outAmount.toString());
    const minOut = BigInt(q.minOutAmount.toString());
    if (out <= 0n) return null;
    return { out, minOut, swapForY };
  } catch (e) {
    if (isHardBlock(e)) markRpcBlocked("dlmm live 403");
    log.debug("dlmm live quote failed", String(e).slice(0, 160));
    throw e;
  }
}

/* -------------------------------------------------------------------------- */
/*  Execution: extract swap instructions from official SDKs                    */
/* -------------------------------------------------------------------------- */

export async function buildMeteoraSwapIxs(args: {
  connection: Connection;
  pool: PoolRef;
  user: PublicKey;
  token: TokenMeta;
  amountIn: bigint;
  minOut: bigint;
  sellingMint: boolean;
}): Promise<TransactionInstruction[]> {
  await loadSdks();
  if (args.pool.venue === "meteora-dlmm") {
    return buildDlmmSwapIxs(args);
  }
  return buildDammV2SwapIxs(args);
}

async function buildDlmmSwapIxs(args: {
  connection: Connection;
  pool: PoolRef;
  user: PublicKey;
  token: TokenMeta;
  amountIn: bigint;
  minOut: bigint;
  sellingMint: boolean;
}): Promise<TransactionInstruction[]> {
  if (!dlmmSdk) throw new Error("DLMM SDK missing");
  const dlmm = await getCachedDlmm(args.connection, args.pool.address);
  const mintX = new PublicKey(String(args.pool.extra.mintX ?? dlmm.tokenX.publicKey));
  const inToken = args.sellingMint ? args.pool.mint : WSOL_MINT;
  const outToken = args.sellingMint ? WSOL_MINT : args.pool.mint;
  const swapForY = inToken.equals(mintX);

  const binArrays = await dlmm.getBinArrayForSwap(swapForY);
  const q = dlmm.swapQuote(
    new BN(args.amountIn.toString()),
    swapForY,
    new BN(config.slippageBps),
    binArrays,
  );
  const minOut = args.minOut > 0n ? new BN(args.minOut.toString()) : q.minOutAmount;

  // Avoid dlmm.swap() — it simulates CU and 429/throws.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyDlmm = dlmm as any;
  const inProg = inToken.equals(anyDlmm.lbPair.tokenXMint)
    ? anyDlmm.tokenX.owner
    : anyDlmm.tokenY.owner;
  const outProg = outToken.equals(anyDlmm.lbPair.tokenXMint)
    ? anyDlmm.tokenX.owner
    : anyDlmm.tokenY.owner;
  const userTokenIn = getAssociatedTokenAddressSync(inToken, args.user, true, inProg);
  const userTokenOut = getAssociatedTokenAddressSync(outToken, args.user, true, outProg);
  const hook = anyDlmm.getPotentialToken2022IxDataAndAccounts(0);
  const extraBins = q.binArraysPubkey.map((pubkey: PublicKey) => ({
    isSigner: false,
    isWritable: true,
    pubkey,
  }));
  const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  const swapIx = await anyDlmm.program.methods
    .swap2(new BN(args.amountIn.toString()), minOut, { slices: hook.slices })
    .accountsPartial({
      lbPair: anyDlmm.pubkey,
      reserveX: anyDlmm.lbPair.reserveX,
      reserveY: anyDlmm.lbPair.reserveY,
      tokenXMint: anyDlmm.lbPair.tokenXMint,
      tokenYMint: anyDlmm.lbPair.tokenYMint,
      tokenXProgram: anyDlmm.tokenX.owner,
      tokenYProgram: anyDlmm.tokenY.owner,
      user: args.user,
      userTokenIn,
      userTokenOut,
      binArrayBitmapExtension: anyDlmm.binArrayBitmapExtension
        ? anyDlmm.binArrayBitmapExtension.publicKey
        : null,
      oracle: anyDlmm.lbPair.oracle,
      hostFeeIn: null,
      memoProgram: MEMO,
    })
    .remainingAccounts(hook.accounts)
    .remainingAccounts(extraBins)
    .instruction();
  return [swapIx];
}

async function buildDammV2SwapIxs(args: {
  connection: Connection;
  pool: PoolRef;
  user: PublicKey;
  token: TokenMeta;
  amountIn: bigint;
  minOut: bigint;
  sellingMint: boolean;
}): Promise<TransactionInstruction[]> {
  if (!cpAmmSdk) throw new Error("DAMM v2 SDK missing");
  const amm = new cpAmmSdk.CpAmm(args.connection);
  const state =
    (args.pool.extra.state as Awaited<ReturnType<typeof amm.fetchPoolState>>) ??
    (await getDammState(args.connection, args.pool.address));

  const inputMint = args.sellingMint ? args.pool.mint : WSOL_MINT;
  const outputMint = args.sellingMint ? WSOL_MINT : args.pool.mint;

  const builder = await amm.swap({
    payer: args.user,
    pool: args.pool.address,
    inputTokenMint: inputMint,
    outputTokenMint: outputMint,
    amountIn: new BN(args.amountIn.toString()),
    minimumAmountOut: new BN(args.minOut.toString()),
    tokenAVault: state.tokenAVault,
    tokenBVault: state.tokenBVault,
    tokenAMint: state.tokenAMint,
    tokenBMint: state.tokenBMint,
    tokenAProgram: tokenProgramFromFlag(state, "A", args.token),
    tokenBProgram: tokenProgramFromFlag(state, "B", args.token),
    referralTokenAccount: null,
  });

  const anyBuilder = builder as unknown as {
    transaction?: { instructions: TransactionInstruction[] };
    instructions?: TransactionInstruction[];
    build?: () => Promise<{ instructions: TransactionInstruction[] }>;
  };
  const dropCb = (ixs: TransactionInstruction[]) =>
    ixs.filter(
      (ix) =>
        ix.programId.toBase58() !==
        "ComputeBudget111111111111111111111111111111",
    );
  if (anyBuilder.instructions) return dropCb(anyBuilder.instructions);
  if (anyBuilder.transaction) return dropCb(anyBuilder.transaction.instructions);
  if (anyBuilder.build) {
    const built = await anyBuilder.build();
    return dropCb(built.instructions);
  }
  throw new Error("Unknown DAMM v2 TxBuilder shape");
}

function tokenProgramFromFlag(
  state: {
    tokenAMint: PublicKey;
    tokenBMint: PublicKey;
    tokenAFlag?: number;
    tokenBFlag?: number;
  },
  side: "A" | "B",
  token: TokenMeta,
): PublicKey {
  const flag = side === "A" ? state.tokenAFlag : state.tokenBFlag;
  if (flag === 0) return TOKEN_PROGRAM_ID;
  if (flag !== undefined && flag !== 0) return TOKEN_2022_PROGRAM_ID;
  const mint = side === "A" ? state.tokenAMint : state.tokenBMint;
  if (mint.equals(token.mint)) return token.tokenProgram;
  if (mint.equals(WSOL_MINT)) return TOKEN_PROGRAM_ID;
  return token.tokenProgram.equals(TOKEN_2022_PROGRAM_ID)
    ? TOKEN_2022_PROGRAM_ID
    : TOKEN_PROGRAM_ID;
}

export function isMeteoraProgram(owner: PublicKey): boolean {
  return (
    owner.equals(METEORA_DLMM_PROGRAM_ID) ||
    owner.equals(METEORA_DAMM_V2_PROGRAM_ID)
  );
}
