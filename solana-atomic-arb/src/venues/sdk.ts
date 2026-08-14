/**
 * Official-SDK instruction builders.
 *
 * Pump.fun   → @pump-fun/pump-sdk          (buyInstructions / sellInstructions)
 * PumpSwap   → @pump-fun/pump-swap-sdk     (buyInstructions / sellInstructions)
 * Meteora    → @meteora-ag/dlmm + cp-amm-sdk
 *
 * Every builder returns raw TransactionInstruction[] so the engine can
 * compose buy + sell into ONE VersionedTransaction.
 */
import {
  Connection,
  PublicKey,
  Transaction,
  type AccountInfo,
  type TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import {
  OnlinePumpSdk,
  PUMP_SDK,
  GLOBAL_PDA,
  getBuyTokenAmountFromSolAmount,
  getSellSolAmountFromTokenAmount,
  type BondingCurve,
  type Global,
} from "@pump-fun/pump-sdk";
import {
  GLOBAL_CONFIG_PDA,
  PUMP_AMM_FEE_CONFIG_PDA,
  PUMP_AMM_SDK,
  type SwapSolanaState,
} from "@pump-fun/pump-swap-sdk";
import {
  AccountLayout,
  MintLayout,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { getMultiple } from "../rpc.js";
import { config } from "../config.js";
import { WSOL_MINT } from "../constants.js";
import { log } from "../logger.js";
import type { PoolRef, TokenMeta } from "../types.js";

import { parseBondingCurve, poolFromCurve, bondingCurvePda } from "./pumpfun.js";
import {
  buildPumpSwapBuyIx,
  buildPumpSwapSellIx,
  parsePumpSwapPool,
  pickAmmFeeRecipient,
  type PumpSwapPoolData,
} from "./pumpswap.js";
import { parseSplAmount, tokenMetaFromMintAccount } from "./common.js";
import { buildMeteoraSwapIxs } from "./meteora.js";

export function slippagePercent(): number {
  // Official Pump / PumpSwap SDKs take percent: 1 => 1%, 0.3 => 30 bps.
  return Math.max(0.05, config.slippageBps / 100);
}

/** getAccountInfo works on public RPC. Never guess TOKEN_PROGRAM_ID. */
export async function resolveTokenMeta(
  connection: Connection,
  mint: PublicKey,
  symbol?: string,
): Promise<TokenMeta> {
  const acc = await accountInfo(connection, mint);
  if (!acc) throw new Error(`mint missing ${mint.toBase58()}`);
  return { ...tokenMetaFromMintAccount(mint, acc), symbol };
}

let pumpOnline: OnlinePumpSdk | null = null;
let cachedGlobal: { at: number; value: Global } | null = null;

function onlinePump(connection: Connection): OnlinePumpSdk {
  if (!pumpOnline) pumpOnline = new OnlinePumpSdk(connection);
  return pumpOnline;
}

async function accountInfo(
  connection: Connection,
  key: PublicKey,
): Promise<AccountInfo<Buffer> | null> {
  // Connection reads are already queued in makeConnection — do not rpcCall again.
  return connection.getAccountInfo(key, "processed");
}

function decodeMintAccount(data: Buffer) {
  const span = MintLayout.span;
  return MintLayout.decode(data.length > span ? data.subarray(0, span) : data);
}

function decodeTokenAmount(data: Buffer): BN {
  const span = AccountLayout.span;
  const buf = data.length > span ? data.subarray(0, span) : data;
  return new BN(AccountLayout.decode(buf).amount.toString());
}

export async function fetchPumpGlobal(connection: Connection): Promise<Global> {
  if (cachedGlobal && Date.now() - cachedGlobal.at < 30_000) {
    return cachedGlobal.value;
  }
  try {
    const g = await onlinePump(connection).fetchGlobal();
    cachedGlobal = { at: Date.now(), value: g };
    return g;
  } catch {
    const acc = await accountInfo(connection, GLOBAL_PDA);
    if (!acc) throw new Error("pump global missing");
    const g = PUMP_SDK.decodeGlobal(acc);
    cachedGlobal = { at: Date.now(), value: g };
    return g;
  }
}

export async function refreshPumpFunOnchain(
  connection: Connection,
  pool: PoolRef,
): Promise<PoolRef> {
  const addr = bondingCurvePda(pool.mint);
  const acc = await accountInfo(connection, addr);
  if (!acc) return pool;
  const parsed = parseBondingCurve(acc.data);
  const next = poolFromCurve(pool.mint, parsed, addr, pool.feeBps);
  return next ?? { ...pool, extra: { ...pool.extra, curve: parsed, complete: parsed.complete } };
}

export async function refreshPumpSwapOnchain(
  connection: Connection,
  pool: PoolRef,
): Promise<PoolRef> {
  try {
    const state = await loadPumpSwapState(connection, pool.address, pool.address);
    const quoteIsWsol = state.pool.quoteMint.equals(WSOL_MINT);
    const baseIsMint = state.pool.baseMint.equals(pool.mint);
    if (!quoteIsWsol || !baseIsMint) return pool;
    return {
      ...pool,
      quoteReserve: BigInt(state.poolQuoteAmount.toString()),
      baseReserve: BigInt(state.poolBaseAmount.toString()),
      extra: {
        ...pool.extra,
        parsed: {
          poolBump: 0,
          index: 0,
          creator: state.pool.creator,
          baseMint: state.pool.baseMint,
          quoteMint: state.pool.quoteMint,
          lpMint: state.pool.lpMint,
          poolBaseTokenAccount: state.pool.poolBaseTokenAccount,
          poolQuoteTokenAccount: state.pool.poolQuoteTokenAccount,
          lpSupply: BigInt(state.pool.lpSupply.toString()),
          coinCreator: state.pool.coinCreator,
        } satisfies PumpSwapPoolData,
        swapStateReady: false,
        feeBpsLive: pool.feeBps,
      },
    };
  } catch (e) {
    log.debug("pumpswap on-chain refresh failed", String(e));
    return pool;
  }
}

/** Fetch live reserves for a pool. Best-effort; returns original on failure. */
export async function refreshPoolOnchain(
  connection: Connection,
  pool: PoolRef,
): Promise<PoolRef> {
  try {
    if (pool.venue === "pumpfun") return await refreshPumpFunOnchain(connection, pool);
    if (pool.venue === "pumpswap") return await refreshPumpSwapOnchain(connection, pool);
    if (pool.venue === "meteora-damm-v2") {
      const { refreshDammV2Reserves } = await import("./meteora.js");
      return await refreshDammV2Reserves(connection, pool);
    }
    if (pool.venue === "meteora-dlmm") {
      // Do NOT quote DLMM here. A 1e6 probe burned Helius RPS and mixed
      // Dex DLMM reserves with live DAMM → GTA6 SUSPICIOUS -5312bps.
      // Execute uses quoteLiveRoute (official DLMM swapQuote) instead.
      return pool;
    }
  } catch (e) {
    log.debug("refreshPoolOnchain failed", { venue: pool.venue, e: String(e) });
  }
  return pool;
}

/* -------------------------------------------------------------------------- */
/*  Pump.fun bonding curve                                                     */
/* -------------------------------------------------------------------------- */

export async function buildPumpFunBuySdk(args: {
  connection: Connection;
  user: PublicKey;
  token: TokenMeta;
  pool: PoolRef;
  tokensOut: bigint;
  maxSol: bigint;
}): Promise<TransactionInstruction[]> {
  const global = await fetchPumpGlobal(args.connection);
  const curvePk = bondingCurvePda(args.token.mint);
  const curveAcc = await accountInfo(args.connection, curvePk);
  if (!curveAcc) throw new Error("bonding curve missing");
  let bondingCurve: BondingCurve;
  try {
    bondingCurve = PUMP_SDK.decodeBondingCurve(curveAcc);
  } catch {
    bondingCurve = PUMP_SDK.decodeBondingCurveNullable(curveAcc) as BondingCurve;
  }
  if (!bondingCurve || bondingCurve.complete) {
    throw new Error("bonding curve complete / unreadable");
  }
  return PUMP_SDK.buyInstructions({
    global,
    bondingCurveAccountInfo: curveAcc,
    bondingCurve,
    associatedUserAccountInfo: null,
    mint: args.token.mint,
    user: args.user,
    amount: new BN(args.tokensOut.toString()),
    solAmount: new BN(args.maxSol.toString()),
    slippage: slippagePercent(),
    tokenProgram: args.token.tokenProgram,
  });
}

export async function buildPumpFunSellSdk(args: {
  connection: Connection;
  user: PublicKey;
  token: TokenMeta;
  pool: PoolRef;
  tokensIn: bigint;
  minSolOut: bigint;
}): Promise<TransactionInstruction[]> {
  const global = await fetchPumpGlobal(args.connection);
  const curvePk = bondingCurvePda(args.token.mint);
  const curveAcc = await accountInfo(args.connection, curvePk);
  if (!curveAcc) throw new Error("bonding curve missing");
  let bondingCurve: BondingCurve;
  try {
    bondingCurve = PUMP_SDK.decodeBondingCurve(curveAcc);
  } catch {
    bondingCurve = PUMP_SDK.decodeBondingCurveNullable(curveAcc) as BondingCurve;
  }
  if (!bondingCurve) throw new Error("bonding curve unreadable");
  const cashback = Boolean(
    (bondingCurve as unknown as { isCashbackCoin?: boolean }).isCashbackCoin,
  );
  return PUMP_SDK.sellInstructions({
    global,
    bondingCurveAccountInfo: curveAcc,
    bondingCurve,
    mint: args.token.mint,
    user: args.user,
    amount: new BN(args.tokensIn.toString()),
    solAmount: new BN(args.minSolOut.toString()),
    slippage: slippagePercent(),
    tokenProgram: args.token.tokenProgram,
    mayhemMode: Boolean(bondingCurve.isMayhemMode),
    cashback,
  });
}

export async function quotePumpFunSdkBuy(
  connection: Connection,
  mint: PublicKey,
  solIn: bigint,
): Promise<bigint | null> {
  try {
    const global = await fetchPumpGlobal(connection);
    const curveAcc = await accountInfo(connection, bondingCurvePda(mint));
    if (!curveAcc) return null;
    const curve = PUMP_SDK.decodeBondingCurveNullable(curveAcc);
    if (!curve || curve.complete) return null;
    const out = getBuyTokenAmountFromSolAmount({
      global,
      feeConfig: null,
      mintSupply: curve.tokenTotalSupply,
      bondingCurve: curve,
      amount: new BN(solIn.toString()),
      quoteMint: WSOL_MINT,
    });
    return BigInt(out.toString());
  } catch {
    return null;
  }
}

export async function quotePumpFunSdkSell(
  connection: Connection,
  mint: PublicKey,
  tokensIn: bigint,
): Promise<bigint | null> {
  try {
    const global = await fetchPumpGlobal(connection);
    const curveAcc = await accountInfo(connection, bondingCurvePda(mint));
    if (!curveAcc) return null;
    const curve = PUMP_SDK.decodeBondingCurveNullable(curveAcc);
    if (!curve || curve.complete) return null;
    const out = getSellSolAmountFromTokenAmount({
      global,
      feeConfig: null,
      mintSupply: curve.tokenTotalSupply,
      bondingCurve: curve,
      amount: new BN(tokensIn.toString()),
    });
    return BigInt(out.toString());
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*  PumpSwap AMM                                                               */
/* -------------------------------------------------------------------------- */

export async function loadPumpSwapState(
  connection: Connection,
  poolKey: PublicKey,
  user: PublicKey,
): Promise<SwapSolanaState> {
  const first = await getMultiple(connection, [
    GLOBAL_CONFIG_PDA,
    PUMP_AMM_FEE_CONFIG_PDA,
    poolKey,
  ], "processed");
  const [gAcc, feeAcc, poolAcc] = first;
  if (!gAcc) throw new Error("pumpswap global_config missing");
  if (!poolAcc) throw new Error("pumpswap pool missing");
  const globalConfig = PUMP_AMM_SDK.decodeGlobalConfig(gAcc);
  const feeConfig = feeAcc ? PUMP_AMM_SDK.decodeFeeConfig(feeAcc) : null;
  const pool = PUMP_AMM_SDK.decodePool(poolAcc);
  const { baseMint, quoteMint, poolBaseTokenAccount, poolQuoteTokenAccount } = pool;
  const rest = await getMultiple(connection, [
    baseMint,
    quoteMint,
    poolBaseTokenAccount,
    poolQuoteTokenAccount,
  ], "processed");
  const [baseMintAcc, quoteMintAcc, poolBaseAcc, poolQuoteAcc] = rest;
  if (!baseMintAcc || !quoteMintAcc || !poolBaseAcc || !poolQuoteAcc) {
    throw new Error("pumpswap vault/mint missing");
  }
  const baseTokenProgram = baseMintAcc.owner;
  const quoteTokenProgram = quoteMintAcc.owner;
  const userBaseTokenAccount = getAssociatedTokenAddressSync(
    baseMint, user, true, baseTokenProgram,
  );
  const userQuoteTokenAccount = getAssociatedTokenAddressSync(
    quoteMint, user, true, quoteTokenProgram,
  );
  const atas = await getMultiple(connection, [
    userBaseTokenAccount,
    userQuoteTokenAccount,
  ], "processed");
  return {
    globalConfig,
    feeConfig,
    poolKey,
    poolAccountInfo: poolAcc,
    pool,
    poolBaseAmount: new BN(AccountLayout.decode(poolBaseAcc.data).amount.toString()),
    poolQuoteAmount: new BN(AccountLayout.decode(poolQuoteAcc.data).amount.toString()),
    baseTokenProgram,
    quoteTokenProgram,
    baseMint,
    baseMintAccount: MintLayout.decode(baseMintAcc.data),
    user,
    userBaseTokenAccount,
    userQuoteTokenAccount,
    userBaseAccountInfo: atas[0] ?? null,
    userQuoteAccountInfo: atas[1] ?? null,
  };
}

export async function buildPumpSwapBuySdk(args: {
  connection: Connection;
  user: PublicKey;
  token: TokenMeta;
  pool: PoolRef;
  tokensOut: bigint;
  maxQuote: bigint;
}): Promise<TransactionInstruction[]> {
  const state = await loadPumpSwapState(args.connection, args.pool.address, args.user);
  // Exact-in: official buyQuoteInput sizes base + maxQuote from live reserves.
  // Exact-out with a Dex token count was PumpSwap 6004 (Left maxQuote < Right).
  return PUMP_AMM_SDK.buyQuoteInput(
    state,
    new BN(args.maxQuote.toString()),
    slippagePercent(),
  );
}

export async function buildPumpSwapSellSdk(args: {
  connection: Connection;
  user: PublicKey;
  token: TokenMeta;
  pool: PoolRef;
  tokensIn: bigint;
  minQuote: bigint;
}): Promise<TransactionInstruction[]> {
  const state = await loadPumpSwapState(args.connection, args.pool.address, args.user);
  return PUMP_AMM_SDK.sellInstructions(
    state,
    new BN(args.tokensIn.toString()),
    new BN(args.minQuote.toString()),
  );
}

/* -------------------------------------------------------------------------- */
/*  Unified leg                                                                */
/* -------------------------------------------------------------------------- */

export async function buildSdkLeg(args: {
  connection: Connection;
  user: PublicKey;
  token: TokenMeta;
  pool: PoolRef;
  side: "buy" | "sell";
  /** raw tokens (exact-out on buy, exact-in on sell) */
  tokens: bigint;
  /** SOL/WSOL bound: max in on buy, min out on sell */
  solBound: bigint;
}): Promise<TransactionInstruction[]> {
  const { pool, side, tokens, solBound } = args;
  if (pool.venue === "pumpfun") {
    return side === "buy"
      ? buildPumpFunBuySdk({ ...args, tokensOut: tokens, maxSol: solBound })
      : buildPumpFunSellSdk({ ...args, tokensIn: tokens, minSolOut: solBound });
  }
  if (pool.venue === "pumpswap") {
    return side === "buy"
      ? buildPumpSwapBuySdk({ ...args, tokensOut: tokens, maxQuote: solBound })
      : buildPumpSwapSellSdk({ ...args, tokensIn: tokens, minQuote: solBound });
  }
  if (pool.venue === "raydium") {
    const { buildRaydiumSwapIxs } = await import("./raydium.js");
    return buildRaydiumSwapIxs({
      user: args.user,
      token: args.token,
      amountIn: side === "buy" ? solBound : tokens,
      minOut: side === "buy" ? tokens : solBound,
      sellingMint: side === "sell",
    });
  }
  // Meteora DLMM / DAMM v2 — official SDKs (bitmap extension included on DLMM).
  if (side === "buy") {
    return buildMeteoraSwapIxs({
      connection: args.connection,
      pool,
      user: args.user,
      token: args.token,
      amountIn: solBound,
      minOut: tokens,
      sellingMint: false,
    });
  }
  return buildMeteoraSwapIxs({
    connection: args.connection,
    pool,
    user: args.user,
    token: args.token,
    amountIn: tokens,
    minOut: solBound,
    sellingMint: true,
  });
}

export function txToIxs(tx: Transaction): TransactionInstruction[] {
  return tx.instructions.filter((ix) => {
    const id = ix.programId.toBase58();
    // Drop any compute-budget the SDK may have prepended — we set our own.
    return id !== "ComputeBudget111111111111111111111111111111";
  });
}

export { TOKEN_PROGRAM_ID, parsePumpSwapPool };
