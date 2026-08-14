/**
 * Chained WSOL → token → WSOL quote.
 * Sell input is ALWAYS the buy output (raw units). No independent estimates.
 */
import { config, sol } from "../config.js";
import type { PoolRef, Quote, VenueId } from "../types.js";
import { quoteBuy, quoteSell } from "../venues/quotes.js";
import { estimateNetworkCost, pickCuPrice, shouldAttachJito } from "./fees.js";
import { applyBpsDown, maxBig, minBig } from "./bn.js";
import { isAbsurdSpreadBps, reserveSpreadBps } from "./units.js";

export interface CostBreakdown {
  pumpFee: bigint;
  meteoraFee: bigint;
  extraPumpFee: bigint;
  priorityFee: bigint;
  jitoTip: bigint;
  networkFee: bigint;
  total: bigint;
}

export interface ChainedEval {
  buy: PoolRef;
  sell: PoolRef;
  solIn: bigint;
  tokens: bigint;
  solOut: bigint;
  gross: bigint;
  costs: CostBreakdown;
  netProfit: bigint;
  minTokenOut: bigint;
  minSolOut: bigint;
  priceImpactBps: number;
  spreadBps: number;
  suspicious: boolean;
  buyQuote: Quote;
  sellQuote: Quote;
  cuPrice: number;
  cuLimit: number;
  quotedAt: number;
  skipReason?: string;
}

const SIZE_GRID: bigint[] = [
  100_000n, 200_000n, 500_000n, 1_000_000n, 2_000_000n, 5_000_000n,
  10_000_000n, 20_000_000n, 50_000_000n, 100_000_000n, 200_000_000n,
  500_000_000n, 1_000_000_000n, 2_000_000_000n, 5_000_000_000n,
  7_277_732_304n, 10_000_000_000n,
];

const DEFAULT_CU = 350_000;
const ABSURD = 2_500; // 25% — 4491335 bps is a data error, not an arb

export function evaluateChained(
  buy: PoolRef,
  sell: PoolRef,
  solIn: bigint,
): ChainedEval {
  const spreadBps = reserveSpreadBps(
    buy.quoteReserve,
    buy.baseReserve,
    sell.quoteReserve,
    sell.baseReserve,
  );
  const suspicious = isAbsurdSpreadBps(spreadBps, ABSURD);

  const empty = (reason: string): ChainedEval => ({
    buy,
    sell,
    solIn,
    tokens: 0n,
    solOut: 0n,
    gross: 0n,
    costs: {
      pumpFee: 0n,
      meteoraFee: 0n,
      extraPumpFee: 0n,
      priorityFee: 0n,
      jitoTip: 0n,
      networkFee: 0n,
      total: 0n,
    },
    netProfit: -(1n << 40n),
    minTokenOut: 0n,
    minSolOut: 0n,
    priceImpactBps: 0,
    spreadBps,
    suspicious,
    buyQuote: {
      venue: buy.venue,
      side: "buy",
      amountIn: solIn,
      amountOut: 0n,
      venueFeeLamports: 0n,
      priceImpactBps: 0,
    },
    sellQuote: {
      venue: sell.venue,
      side: "sell",
      amountIn: 0n,
      amountOut: 0n,
      venueFeeLamports: 0n,
      priceImpactBps: 0,
    },
    cuPrice: 1,
    cuLimit: DEFAULT_CU,
    quotedAt: Date.now(),
    skipReason: reason,
  });

  if (solIn <= 0n) return empty("solIn<=0");
  if (suspicious) return empty(`SUSPICIOUS_QUOTE spread=${spreadBps}bps`);
  if (buy.mint.toBase58() !== sell.mint.toBase58()) {
    return empty("mint mismatch");
  }

  // 1) venue A buy — exact token out
  const buyQ = quoteBuy(solIn, buy);
  if (buyQ.amountOut <= 0n) return empty("buy out=0");

  // 2) venue B sell — EXACT raw tokens from step 1
  const sellQ = quoteSell(buyQ.amountOut, sell);
  if (sellQ.amountOut <= 0n) return empty("sell out=0");

  const extraBps = BigInt(config.pumpExtraFeeBps ?? 80);
  const extraPumpFee =
    buy.venue === "pumpswap" || buy.venue === "pumpfun"
      ? (solIn * extraBps) / 10_000n
      : 0n;

  const gross = sellQ.amountOut - solIn;
  const cuLimit = DEFAULT_CU;
  const cuPrice = pickCuPrice({
    grossEdge: maxBig(gross - extraPumpFee, 0n),
    cuLimit,
  });
  const jito = shouldAttachJito(gross - extraPumpFee)
    ? pickJitoTip(gross - extraPumpFee)
    : 0n;
  const netCost = estimateNetworkCost({
    cuLimit,
    cuPriceMicroLamports: cuPrice,
    jitoTip: jito,
  });

  const pumpFee =
    buy.venue === "pumpswap" || buy.venue === "pumpfun"
      ? buyQ.venueFeeLamports
      : sell.venue === "pumpswap" || sell.venue === "pumpfun"
        ? sellQ.venueFeeLamports
        : 0n;
  const meteoraFee =
    buy.venue.startsWith("meteora")
      ? buyQ.venueFeeLamports
      : sell.venue.startsWith("meteora")
        ? sellQ.venueFeeLamports
        : 0n;

  const costs: CostBreakdown = {
    pumpFee,
    meteoraFee,
    extraPumpFee,
    priorityFee: netCost.priorityFee,
    jitoTip: jito,
    networkFee: netCost.baseFee,
    total: extraPumpFee + netCost.total,
  };

  // Venue fees already come out of the CPMM quotes. Extra pump + network + jito
  // still leave the wallet.
  const netProfit = sellQ.amountOut - solIn - costs.total;
  const slip = BigInt(config.slippageBps);
  const minTokenOut = applyBpsDown(buyQ.amountOut, slip);
  const slipOut = applyBpsDown(sellQ.amountOut, slip);
  const floor = solIn + config.minProfitLamports;
  const minSolOut = slipOut > floor ? slipOut : floor;

  return {
    buy,
    sell,
    solIn,
    tokens: buyQ.amountOut,
    solOut: sellQ.amountOut,
    gross,
    costs,
    netProfit,
    minTokenOut,
    minSolOut,
    priceImpactBps: buyQ.priceImpactBps + sellQ.priceImpactBps,
    spreadBps,
    suspicious: false,
    buyQuote: buyQ,
    sellQuote: sellQ,
    cuPrice,
    cuLimit,
    quotedAt: Date.now(),
  };
}

export function pickJitoTip(grossAfterVenue: bigint): bigint {
  if (!config.jitoEnabled) return 0n;
  const configured = config.jitoTipLamports;
  // Tip is a cost: at most 15% of remaining gross, never above configured.
  const cap = (grossAfterVenue * 1_500n) / 10_000n;
  if (cap < 1_000n) return 0n;
  return configured < cap ? configured : cap;
}

/** Try a size grid + both already-oriented pools. Returns best NET or null. */
export function sizeAndEvaluate(
  buy: PoolRef,
  sell: PoolRef,
  walletHeadroom: bigint,
): ChainedEval | null {
  const capBuy =
    (buy.quoteReserve * BigInt(Math.floor(config.maxPoolFraction * 10_000))) /
    10_000n;
  const capSell =
    (sell.quoteReserve * BigInt(Math.floor(config.maxPoolFraction * 10_000))) /
    10_000n;
  const hi = minBig(
    config.maxSolPerTrade,
    minBig(walletHeadroom, minBig(capBuy, capSell)),
  );
  if (hi < 80_000n) return null;

  let best: ChainedEval | null = null;
  for (const s of SIZE_GRID) {
    if (s > hi) continue;
    const ev = evaluateChained(buy, sell, s);
    if (ev.skipReason) continue;
    if (ev.netProfit < config.minProfitLamports) continue;
    if (!best || ev.netProfit > best.netProfit) best = ev;
  }
  // also try max allowed
  const evHi = evaluateChained(buy, sell, hi);
  if (
    !evHi.skipReason &&
    evHi.netProfit >= config.minProfitLamports &&
    (!best || evHi.netProfit > best.netProfit)
  ) {
    best = evHi;
  }
  return best;
}

export function formatCandidate(ev: ChainedEval, symbol: string): string {
  return (
    `ARBITRAGE CANDIDATE ${symbol}  ${ev.buy.venue}→${ev.sell.venue}\n` +
    `  inputSol=${sol(ev.solIn)}  tokens=${ev.tokens}  venueBOut=${sol(ev.solOut)}\n` +
    `  gross=${sol(ev.gross)}  pumpFee=${sol(ev.costs.pumpFee)}  meteoraFee=${sol(ev.costs.meteoraFee)}\n` +
    `  extraPump=${sol(ev.costs.extraPumpFee)}  priority=${sol(ev.costs.priorityFee)}  jito=${sol(ev.costs.jitoTip)}\n` +
    `  network=${sol(ev.costs.networkFee)}  impact=${ev.priceImpactBps}bps  spread=${ev.spreadBps}bps\n` +
    `  NET_PROFIT=${sol(ev.netProfit)}  minTokenOut=${ev.minTokenOut}  minSolOut=${sol(ev.minSolOut)}`
  );
}

export function venuePairLabel(a: VenueId, b: VenueId): string {
  return `${a}→${b}`;
}
