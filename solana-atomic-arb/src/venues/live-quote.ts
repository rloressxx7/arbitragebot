/**
 * On-chain quotes from official SDKs. DexScreener CPMM is a screen only —
 * executing with those token counts caused PumpSwap 6004 (maxQuote too low)
 * and DAMM 6002 (minOut too high).
 */
import { Connection, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import {
  buyQuoteInput,
  sellBaseInput,
} from "@pump-fun/pump-swap-sdk";
import { config, sol } from "../config.js";
import { WSOL_MINT } from "../constants.js";
import { log } from "../logger.js";
import type { PoolRef, TokenMeta } from "../types.js";
import { slippagePercent, loadPumpSwapState } from "./sdk.js";
import { ensureMeteoraSdks, getDammState, quoteDlmmLive } from "./meteora.js";
import {
  quotePumpFunSdkBuy,
  quotePumpFunSdkSell,
} from "./sdk.js";

export interface LiveLeg {
  tokens: bigint;
  sol: bigint;
  /** Conservative bound: max SOL in on buy, min SOL out on sell. */
  bound: bigint;
  /** Buy ix minOut (default = tokens). */
  floor?: bigint;
}

export interface LiveRoute {
  tokens: bigint;
  /** Buy ix floor (may be < tokens). Sell uses `tokens`. */
  buyMinOut: bigint;
  solOut: bigint;
  maxSolIn: bigint;
  minSolOut: bigint;
}

let lastErr = "";

export function lastLiveQuoteError(): string {
  return lastErr || "unknown";
}

function fail(msg: string): null {
  lastErr = msg;
  return null;
}

export async function quoteLiveBuy(
  connection: Connection,
  pool: PoolRef,
  solIn: bigint,
  token: TokenMeta,
): Promise<LiveLeg | null> {
  try {
    if (pool.venue === "pumpswap") {
      const state = await loadPumpSwapState(connection, pool.address, pool.address);
      const q = buyQuoteInput({
        quote: new BN(solIn.toString()),
        slippage: slippagePercent(),
        baseReserve: state.poolBaseAmount,
        quoteReserve: state.poolQuoteAmount,
        virtualQuoteReserves: state.pool.virtualQuoteReserves,
        globalConfig: state.globalConfig,
        baseMintAccount: state.baseMintAccount,
        baseMint: state.baseMint,
        coinCreator: state.pool.coinCreator,
        creator: state.pool.creator,
        feeConfig: state.feeConfig,
      });
      return {
        tokens: BigInt(q.base.toString()),
        sol: solIn,
        bound: BigInt(q.maxQuote.toString()),
        floor: BigInt(q.base.toString()),
      };
    }
    if (pool.venue === "meteora-damm-v2") {
      return quoteDamm(connection, pool, solIn, token, false);
    }
    if (pool.venue === "meteora-dlmm") {
      const q = await quoteDlmmLive(connection, pool, solIn, false);
      if (!q) return fail(`meteora-dlmm buy: ${lastLiveQuoteError() || "sdk quote empty"}`);
      // Sell expected out so the token ATA can close (minOut left 0.3% dust = 0.002 rent).
      return { tokens: q.out, sol: solIn, bound: solIn, floor: q.minOut > 0n ? q.minOut : q.out };
    }
    if (pool.venue === "raydium") {
      const { quoteRaydiumBuy } = await import("./raydium.js");
      const q = quoteRaydiumBuy(solIn, pool);
      if (q.amountOut <= 0n) return fail("raydium buy: out=0");
      return { tokens: q.amountOut, sol: solIn, bound: solIn, floor: q.amountOut };
    }
    if (pool.venue === "pumpfun") {
      const out = await quotePumpFunSdkBuy(connection, pool.mint, solIn);
      if (!out || out <= 0n) return fail("pumpfun buy: curve empty");
      return { tokens: out, sol: solIn, bound: solIn };
    }
    return fail(`${pool.venue} buy: unsupported`);
  } catch (e) {
    log.debug("live buy quote failed", { venue: pool.venue, e: String(e).slice(0, 160) });
    return fail(`${pool.venue} buy: ${String(e).slice(0, 140)}`);
  }
}

export async function quoteLiveSell(
  connection: Connection,
  pool: PoolRef,
  tokens: bigint,
  token: TokenMeta,
): Promise<LiveLeg | null> {
  try {
    if (tokens <= 0n) return fail(`${pool.venue} sell: tokens=0`);
    if (pool.venue === "pumpswap") {
      const state = await loadPumpSwapState(connection, pool.address, pool.address);
      const q = sellBaseInput({
        base: new BN(tokens.toString()),
        slippage: slippagePercent(),
        baseReserve: state.poolBaseAmount,
        quoteReserve: state.poolQuoteAmount,
        virtualQuoteReserves: state.pool.virtualQuoteReserves,
        globalConfig: state.globalConfig,
        baseMintAccount: state.baseMintAccount,
        baseMint: state.baseMint,
        coinCreator: state.pool.coinCreator,
        creator: state.pool.creator,
        feeConfig: state.feeConfig,
      });
      return {
        tokens,
        sol: BigInt(q.uiQuote.toString()),
        bound: BigInt(q.minQuote.toString()),
      };
    }
    if (pool.venue === "meteora-damm-v2") {
      return quoteDamm(connection, pool, tokens, token, true);
    }
    if (pool.venue === "meteora-dlmm") {
      const q = await quoteDlmmLive(connection, pool, tokens, true);
      if (!q) return fail(`meteora-dlmm sell: ${lastLiveQuoteError() || "sdk quote empty"}`);
      return { tokens, sol: q.out, bound: q.minOut };
    }
    if (pool.venue === "raydium") {
      const { quoteRaydiumSell } = await import("./raydium.js");
      const q = quoteRaydiumSell(tokens, pool);
      if (q.amountOut <= 0n) return fail("raydium sell: out=0");
      return { tokens, sol: q.amountOut, bound: q.amountOut };
    }
    if (pool.venue === "pumpfun") {
      const out = await quotePumpFunSdkSell(connection, pool.mint, tokens);
      if (!out || out <= 0n) return fail("pumpfun sell: curve empty");
      return { tokens, sol: out, bound: out };
    }
    return fail(`${pool.venue} sell: unsupported`);
  } catch (e) {
    log.debug("live sell quote failed", { venue: pool.venue, e: String(e).slice(0, 160) });
    return fail(`${pool.venue} sell: ${String(e).slice(0, 140)}`);
  }
}

export async function quoteLiveRoute(
  connection: Connection,
  buy: PoolRef,
  sell: PoolRef,
  solIn: bigint,
  token: TokenMeta,
  opts?: { silent?: boolean },
): Promise<LiveRoute | null> {
  lastErr = "";
  const b = await quoteLiveBuy(connection, buy, solIn, token);
  if (!b || b.tokens <= 0n) return fail(lastErr || `${buy.venue} buy empty`);
  // Sell the FULL buy output — not a slippage floor (that left GTA6 dust).
  const s = await quoteLiveSell(connection, sell, b.tokens, token);
  if (!s || s.sol <= 0n) return fail(lastErr || `${sell.venue} sell empty`);
  const route: LiveRoute = {
    tokens: b.tokens,
    buyMinOut: b.floor && b.floor > 0n ? b.floor : b.tokens,
    solOut: s.sol,
    maxSolIn: b.bound > solIn ? b.bound : solIn,
    minSolOut: s.bound,
  };
  if (!opts?.silent) {
    log.info("live-q", {
      route: `${buy.venue}→${sell.venue}`,
      in: sol(solIn),
      tokens: route.tokens.toString(),
      out: sol(route.solOut),
      maxSolIn: sol(route.maxSolIn),
      minSolOut: sol(route.minSolOut),
      net: sol(route.solOut - solIn),
    });
  }
  return route;
}

/**
 * Python signal only: quote THIS buy→sell. Never flip. Never scan other pairs.
 * Size only — not a send gate.
 */
export async function quoteLiveFixed(
  connection: Connection,
  buy: PoolRef,
  sell: PoolRef,
  solIn: bigint,
  token: TokenMeta,
): Promise<(LivePick & { solIn: bigint; net: bigint }) | null> {
  const q = await quoteLiveRoute(connection, buy, sell, solIn, token, { silent: true });
  if (!q) return null;
  return {
    ...q,
    buy,
    sell,
    flipped: false,
    solIn,
    net: q.solOut - solIn,
  };
}

async function quoteDamm(
  connection: Connection,
  pool: PoolRef,
  amountIn: bigint,
  token: TokenMeta,
  sellingMint: boolean,
): Promise<LiveLeg | null> {
  await ensureMeteoraSdks();
  const cpAmmSdk = await import("@meteora-ag/cp-amm-sdk");
  const amm = new cpAmmSdk.CpAmm(connection);
  const state =
    (pool.extra.state as Awaited<ReturnType<typeof amm.fetchPoolState>>) ??
    (await getDammState(connection, pool.address));
  const slot = await connection.getSlot("processed");
  const blockTime = (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  const tokenA = new PublicKey(state.tokenAMint);
  const tokenB = new PublicKey(state.tokenBMint);
  const decA = tokenA.equals(token.mint) ? token.decimals : 9;
  const decB = tokenB.equals(token.mint) ? token.decimals : 9;
  const inputMint = sellingMint ? pool.mint : WSOL_MINT;
  // getAmountWithSlippage treats this as basis points.
  const q = amm.getQuote({
    inAmount: new BN(amountIn.toString()),
    inputTokenMint: inputMint,
    slippage: config.slippageBps,
    poolState: state,
    currentTime: blockTime,
    currentSlot: slot,
    tokenADecimal: decA,
    tokenBDecimal: decB,
    hasReferral: false,
  });
  const out = BigInt(q.swapOutAmount.toString());
  const minOut = BigInt(q.minSwapOutAmount.toString());
  if (out <= 0n) return fail("meteora-damm-v2: getQuote out=0");
  if (sellingMint) {
    return { tokens: amountIn, sol: out, bound: minOut };
  }
  return {
    tokens: out,
    sol: amountIn,
    bound: amountIn,
    floor: minOut > 0n ? minOut : out,
  };
}

export interface LivePick extends LiveRoute {
  buy: PoolRef;
  sell: PoolRef;
  flipped: boolean;
}

/**
 * Dex mid often has the direction backwards (App damm→dlmm live −10%).
 * Quote both ways; pick the greener live NET.
 */
export async function quoteLiveBest(
  connection: Connection,
  buy: PoolRef,
  sell: PoolRef,
  solIn: bigint,
  token: TokenMeta,
): Promise<LivePick | null> {
  return quoteLiveAll(connection, [buy, sell], solIn, token);
}

/**
 * Every directed venue pair on this mint. Thin DLMM bins are skipped, not fatal.
 * Send the greener LIVE route — Dex "profit side" is only a hint.
 */
export async function quoteLiveAll(
  connection: Connection,
  pools: PoolRef[],
  solIn: bigint,
  token: TokenMeta,
): Promise<LivePick | null> {
  const seen = new Set<string>();
  const uniq: PoolRef[] = [];
  for (const p of pools) {
    const k = `${p.venue}:${p.address.toBase58()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(p);
  }
  if (uniq.length < 2) return null;

  let skipDlmm = false;
  try {
    const { dlmmExecBlocked } = await import("../execution/rank.js");
    skipDlmm = dlmmExecBlocked();
  } catch {
    /* keep going */
  }

  let best: LivePick | null = null;
  let bestNet = -(1n << 60n);
  const rows: string[] = [];

  for (let i = 0; i < uniq.length; i++) {
    for (let j = 0; j < uniq.length; j++) {
      if (i === j) continue;
      const buy = uniq[i]!;
      const sell = uniq[j]!;
      if (
        skipDlmm &&
        (buy.venue === "meteora-dlmm" || sell.venue === "meteora-dlmm")
      ) {
        rows.push(`${buy.venue}→${sell.venue}:skip-dlmm`);
        continue;
      }
      const q = await quoteLiveRoute(connection, buy, sell, solIn, token);
      if (!q) {
        const err = lastLiveQuoteError();
        const thin = /INSUFFICIENT|thin|empty/i.test(err) ? "thin" : "fail";
        rows.push(`${buy.venue}→${sell.venue}:${thin}`);
        continue;
      }
      const net = q.solOut - solIn;
      rows.push(`${buy.venue}→${sell.venue}:${sol(net)}`);
      if (net > bestNet) {
        bestNet = net;
        best = { ...q, buy, sell, flipped: false };
      }
    }
  }

  log.info("live-q all", {
    n: rows.length,
    best: best
      ? `${best.buy.venue}→${best.sell.venue} ${sol(bestNet)}`
      : "none",
    rows,
  });
  return best;
}

const SIZE_GRID = [300_000n, 600_000n, 1_200_000n, 2_500_000n];

/**
 * Probe every directed pair, then size-grid BOTH ways of the top pair.
 * A→B red does NOT imply B→A green: fees+spread tax both directions.
 */
export async function quoteLiveSized(
  connection: Connection,
  pools: PoolRef[],
  maxSolIn: bigint,
  token: TokenMeta,
): Promise<(LivePick & { solIn: bigint; net: bigint }) | null> {
  // Fast path: one probe, all directed pairs. The 6×2 grid burned Helius
  // (20+ 429s) and missed windows. Only grid if we are almost green.
  const probe = maxSolIn < 500_000n ? maxSolIn : 500_000n;
  if (probe < 200_000n) return null;
  const pair = await quoteLiveAll(connection, pools, probe, token);
  if (!pair) return null;
  const probeNet = pair.solOut - probe;
  if (probeNet > 0n) {
    return { ...pair, solIn: probe, net: probeNet };
  }
  if (probeNet < -8_000n) {
    log.info("live-q both-ways", {
      pick: `${pair.buy.venue}→${pair.sell.venue} ${sol(probe)} net ${sol(probeNet)}`,
      note: "both directions red = fees+spread (not a one-way street)",
    });
    return { ...pair, solIn: probe, net: probeNet };
  }

  let hot = false;
  try {
    const { rpcRecentlyLimited } = await import("../rpc.js");
    hot = rpcRecentlyLimited(8_000);
  } catch {
    /* ok */
  }

  const dirs: [PoolRef, PoolRef, string][] = [
    [pair.buy, pair.sell, `${pair.buy.venue}→${pair.sell.venue}`],
    [pair.sell, pair.buy, `${pair.sell.venue}→${pair.buy.venue}`],
  ];
  const sizes = hot
    ? [300_000n, 600_000n].filter((s) => s <= maxSolIn)
    : [...SIZE_GRID.filter((s) => s <= maxSolIn), maxSolIn];

  let best: (LivePick & { solIn: bigint; net: bigint }) | null = null;
  const byDir: Record<string, string[]> = {};

  for (const [buy, sell, label] of dirs) {
    byDir[label] = [];
    const seen = new Set<string>();
    for (const s of sizes) {
      const k = s.toString();
      if (seen.has(k) || s < 200_000n) continue;
      seen.add(k);
      const q = await quoteLiveRoute(connection, buy, sell, s, token);
      if (!q) {
        byDir[label]!.push(`${sol(s)}:fail`);
        continue;
      }
      const net = q.solOut - s;
      byDir[label]!.push(`${sol(s)}:${sol(net)}`);
      if (!best || net > best.net) {
        best = {
          ...q,
          buy,
          sell,
          flipped: buy.venue !== pair.buy.venue,
          solIn: s,
          net,
        };
      }
    }
  }

  const keys = Object.keys(byDir);
  log.info("live-q both-ways", {
    fwd: keys[0],
    fwdTried: byDir[keys[0]!],
    rev: keys[1],
    revTried: byDir[keys[1]!],
    pick: best
      ? `${best.buy.venue}→${best.sell.venue} ${sol(best.solIn)} net ${sol(best.net)}`
      : "none",
    note:
      best && best.net <= 0n
        ? "both directions red = fees+spread (not a one-way street)"
        : "picked greener live side",
  });
  return best;
}
