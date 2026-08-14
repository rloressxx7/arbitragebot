import { config, sol } from "../config.js";
import type { PoolRef, Quote, VenueId } from "../types.js";
import { estimateNetworkCost, pickCuPrice, shouldAttachJito } from "./fees.js";
import { maxBig, minBig } from "./bn.js";
import { reserveSpreadBps } from "./units.js";

export interface QuoteFns {
  buy: (solIn: bigint, pool: PoolRef) => Quote;
  sell: (tokensIn: bigint, pool: PoolRef) => Quote;
}

export interface SizedArb {
  solIn: bigint;
  tokens: bigint;
  solOut: bigint;
  venueFees: bigint;
  networkFees: bigint;
  jitoTip: bigint;
  netProfit: bigint;
  buyQuote: Quote;
  sellQuote: Quote;
  cuPrice: number;
  cuLimit: number;
}

const DEFAULT_CU = 350_000;

/**
 * Ternary-search the input size that maximises NET profit after venue fees
 * and a conservative network-fee model. Works for any monotone quote pair
 * (bonding curve, CPMM, DLMM).
 *
 * We never size above:
 *   - MAX_SOL_PER_TRADE
 *   - maxPoolFraction of either pool's quote reserve
 *   - wallet-headroom (passed in)
 */
export function optimizeArb(
  buyPool: PoolRef,
  sellPool: PoolRef,
  fns: QuoteFns,
  walletHeadroom: bigint,
): SizedArb | null {
  const capBuy = (buyPool.quoteReserve * BigInt(Math.floor(config.maxPoolFraction * 10_000))) /
    10_000n;
  const capSell = (sellPool.quoteReserve * BigInt(Math.floor(config.maxPoolFraction * 10_000))) /
    10_000n;
  let hi = minBig(
    config.maxSolPerTrade,
    minBig(walletHeadroom, minBig(capBuy, capSell)),
  );
  if (hi < 50_000n) return null;

  const evaluate = (solIn: bigint): SizedArb | null => {
    if (solIn <= 0n) return null;
    const buyQ = fns.buy(solIn, buyPool);
    if (buyQ.amountOut <= 0n) return null;
    const sellQ = fns.sell(buyQ.amountOut, sellPool);
    if (sellQ.amountOut <= 0n) return null;

    const gross = sellQ.amountOut - solIn;
    const cuLimit = DEFAULT_CU;
    const cuPrice = pickCuPrice({ grossEdge: maxBig(gross, 0n), cuLimit });
    const jito = shouldAttachJito(gross) ? config.jitoTipLamports : 0n;
    const netCost = estimateNetworkCost({
      cuLimit,
      cuPriceMicroLamports: cuPrice,
      jitoTip: jito,
    });
    const net = sellQ.amountOut - solIn - netCost.total;
    return {
      solIn,
      tokens: buyQ.amountOut,
      solOut: sellQ.amountOut,
      venueFees: buyQ.venueFeeLamports + sellQ.venueFeeLamports,
      networkFees: netCost.total - jito,
      jitoTip: jito,
      netProfit: net,
      buyQuote: buyQ,
      sellQuote: sellQ,
      cuPrice,
      cuLimit,
    };
  };

  // Ternary search on a discrete lamport range.
  let lo = 50_000n;
  let best: SizedArb | null = null;
  for (let i = 0; i < 28; i++) {
    if (hi - lo < 2_000n) break;
    const m1 = lo + (hi - lo) / 3n;
    const m2 = hi - (hi - lo) / 3n;
    const a = evaluate(m1);
    const b = evaluate(m2);
    const pa = a?.netProfit ?? -(1n << 60n);
    const pb = b?.netProfit ?? -(1n << 60n);
    if (pa < pb) {
      lo = m1;
      if (b && (!best || b.netProfit > best.netProfit)) best = b;
    } else {
      hi = m2;
      if (a && (!best || a.netProfit > best.netProfit)) best = a;
    }
  }

  // Refine around the best with a few extra samples (including tiny sizes).
  const seeds: bigint[] = [];
  if (best) {
    seeds.push(
      best.solIn / 2n,
      (best.solIn * 3n) / 4n,
      best.solIn,
      (best.solIn * 5n) / 4n,
      best.solIn * 2n,
    );
  }
  seeds.push(80_000n, 150_000n, 300_000n, 500_000n, 1_000_000n, 2_000_000n);
  for (const s of seeds) {
    if (s <= 0n || s > minBig(config.maxSolPerTrade, walletHeadroom)) continue;
    const ev = evaluate(s);
    if (ev && (!best || ev.netProfit > best.netProfit)) best = ev;
  }

  if (!best || best.netProfit < config.minProfitLamports) return null;
  return best;
}

export function formatSized(s: SizedArb, buy: VenueId, sell: VenueId): string {
  return (
    `buy ${buy} → sell ${sell} | in ${sol(s.solIn)} SOL | out ${sol(s.solOut)} SOL | ` +
    `venueFees ${sol(s.venueFees)} | net ${sol(s.netProfit)} SOL`
  );
}

export function poolPriceNative(p: PoolRef): number {
  const tagged = Number(p.extra?.priceNative);
  if (Number.isFinite(tagged) && tagged > 0) return tagged;
  return 0;
}

/** Mid-price spread in bps. Prefer tagged Dex prices; else raw reserves. */
export function midSpreadBps(buy: PoolRef, sell: PoolRef): number {
  const pb = Number(buy.extra?.priceNative);
  const ps = Number(sell.extra?.priceNative);
  if (pb > 0 && ps > 0) {
    const a = BigInt(Math.round(pb * 1e18));
    const b = BigInt(Math.round(ps * 1e18));
    if (a > 0n) return Number((b * 10_000n) / a - 10_000n);
  }
  return reserveSpreadBps(
    buy.quoteReserve,
    buy.baseReserve,
    sell.quoteReserve,
    sell.baseReserve,
  );
}

/**
 * Size a DexScreener / mid-price screen. Do NOT treat reconstructed DLMM
 * reserves as a real CPMM — that invented the fake 9% CHEEMS edge.
 */
export function sizeFromMidPrice(
  buyPool: PoolRef,
  sellPool: PoolRef,
  walletHeadroom: bigint,
): SizedArb | null {
  const pb = poolPriceNative(buyPool);
  const ps = poolPriceNative(sellPool);
  if (!(pb > 0) || !(ps > 0) || ps <= pb) return null;

  const feeBps = buyPool.feeBps + sellPool.feeBps + config.feeSafetyBps + 80;
  const mid = midSpreadBps(buyPool, sellPool);
  // Need mid to cover both venue fees + 80 bps impact pad. 209 bps mid
  // with 70 bps fees is NOT a send — that was the money burner.
  if (mid <= feeBps) return null;

  const smaller =
    buyPool.quoteReserve < sellPool.quoteReserve
      ? buyPool.quoteReserve
      : sellPool.quoteReserve;

  let hi = minBig(config.maxSolPerTrade, walletHeadroom);
  if (smaller > 0n) {
    const cap = (smaller * 800n) / 10_000n; // 8%
    if (cap > 80_000n) hi = minBig(hi, cap);
  }
  if (hi < 80_000n) {
    hi = minBig(config.maxSolPerTrade, walletHeadroom);
  }
  if (hi < 80_000n) return null;

  const buyKeep = 1 - buyPool.feeBps / 10_000;
  const sellKeep = 1 - sellPool.feeBps / 10_000;
  const impact = Math.min(0.25, Number(hi) / Math.max(1, Number(smaller)));
  const outFloat = Number(hi) * (ps / pb) * buyKeep * sellKeep * (1 - impact);
  const solOut = BigInt(Math.max(0, Math.floor(outFloat)));
  const network = 50_000n; // sig + priority + pumpapi tip
  const net = solOut - hi - network;
  const floor =
    config.minProfitLamports > 20_000n ? config.minProfitLamports : 20_000n;
  if (net < floor) return null;

  const tokens = BigInt(
    Math.max(1, Math.floor((Number(hi) / 1e9 / pb) * buyKeep * 1e6)),
  );

  return {
    solIn: hi,
    tokens,
    solOut,
    venueFees: (hi * BigInt(feeBps)) / 10_000n,
    networkFees: network,
    jitoTip: 0n,
    netProfit: net,
    buyQuote: {
      venue: buyPool.venue,
      side: "buy",
      amountIn: hi,
      amountOut: tokens,
      venueFeeLamports: 0n,
      priceImpactBps: Math.floor(impact * 10_000),
    },
    sellQuote: {
      venue: sellPool.venue,
      side: "sell",
      amountIn: tokens,
      amountOut: solOut,
      venueFeeLamports: 0n,
      priceImpactBps: Math.floor(impact * 10_000),
    },
    cuPrice: 1,
    cuLimit: 350_000,
  };
}
