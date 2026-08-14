import { BPS_DENOM } from "../constants.js";
import { applyBpsDown, minBig } from "./bn.js";

/**
 * Constant-product (x * y = k) quotes used by PumpSwap and Meteora DAMM v2.
 * Fees are taken from the input (standard Uniswap-v2 style).
 */
export function cpmmBuyBaseForQuote(
  quoteIn: bigint,
  quoteReserve: bigint,
  baseReserve: bigint,
  feeBps: number,
): { baseOut: bigint; feePaid: bigint } {
  if (quoteIn <= 0n || quoteReserve <= 0n || baseReserve <= 0n) {
    return { baseOut: 0n, feePaid: 0n };
  }
  const feePaid = (quoteIn * BigInt(feeBps)) / BPS_DENOM;
  const net = quoteIn - feePaid;
  const baseOut = (net * baseReserve) / (quoteReserve + net);
  return { baseOut: minBig(baseOut, baseReserve - 1n), feePaid };
}

export function cpmmSellBaseForQuote(
  baseIn: bigint,
  quoteReserve: bigint,
  baseReserve: bigint,
  feeBps: number,
): { quoteOut: bigint; feePaid: bigint } {
  if (baseIn <= 0n || quoteReserve <= 1n || baseReserve <= 0n) {
    return { quoteOut: 0n, feePaid: 0n };
  }
  const gross = (baseIn * quoteReserve) / (baseReserve + baseIn);
  const feePaid = (gross * BigInt(feeBps)) / BPS_DENOM;
  const quoteOut = gross - feePaid;
  return { quoteOut: minBig(quoteOut, quoteReserve - 1n), feePaid };
}

/** How much quote do I need to spend to receive `baseOut` tokens? */
export function cpmmQuoteInForBaseOut(
  baseOut: bigint,
  quoteReserve: bigint,
  baseReserve: bigint,
  feeBps: number,
): { quoteIn: bigint; feePaid: bigint } {
  if (baseOut <= 0n || baseOut >= baseReserve) {
    return { quoteIn: 1n << 62n, feePaid: 0n };
  }
  const net = (baseOut * quoteReserve + (baseReserve - baseOut) - 1n) /
    (baseReserve - baseOut);
  const quoteIn =
    (net * BPS_DENOM + (BPS_DENOM - BigInt(feeBps)) - 1n) /
    (BPS_DENOM - BigInt(feeBps));
  const feePaid = quoteIn - net;
  return { quoteIn, feePaid };
}

export function cpmmSpotPrice(
  quoteReserve: bigint,
  baseReserve: bigint,
): number {
  if (baseReserve === 0n) return Infinity;
  return Number(quoteReserve) / Number(baseReserve);
}

export function priceImpactBps(
  amountIn: bigint,
  reserveIn: bigint,
): number {
  if (reserveIn === 0n) return 10_000;
  return Number((amountIn * BPS_DENOM) / reserveIn);
}

export function applySlippageDown(amount: bigint, slippageBps: number): bigint {
  return applyBpsDown(amount, BigInt(slippageBps));
}
