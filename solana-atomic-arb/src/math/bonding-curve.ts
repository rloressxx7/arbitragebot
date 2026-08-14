import { BPS_DENOM } from "../constants.js";
import { minBig } from "./bn.js";

export interface BondingCurveState {
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
  creator: string;
}

/**
 * Pump.fun bonding curve is a virtual-reserve constant product.
 * Fees are charged on the SOL side (protocol + creator).
 *
 * Buy: fee is added on top of the curve cost (user pays more SOL).
 * Sell: fee is taken from the curve output (user receives less SOL).
 */
export function curveBuyTokensForSol(
  state: BondingCurveState,
  solIn: bigint,
  feeBps: number,
): { tokensOut: bigint; feePaid: bigint; solToCurve: bigint } {
  if (solIn <= 1n || state.complete || state.realTokenReserves === 0n) {
    return { tokensOut: 0n, feePaid: 0n, solToCurve: 0n };
  }
  const solToCurve = (solIn * BPS_DENOM) / (BPS_DENOM + BigInt(feeBps));
  const feePaid = solIn - solToCurve;
  const tokensOut =
    (solToCurve * state.virtualTokenReserves) /
    (state.virtualSolReserves + solToCurve);
  return {
    tokensOut: minBig(tokensOut, state.realTokenReserves),
    feePaid,
    solToCurve,
  };
}

export function curveSolForTokensOut(
  state: BondingCurveState,
  tokensOut: bigint,
  feeBps: number,
): { solIn: bigint; feePaid: bigint } {
  const amount = minBig(tokensOut, state.realTokenReserves);
  if (amount === 0n || amount >= state.virtualTokenReserves) {
    return { solIn: 1n << 62n, feePaid: 0n };
  }
  const solToCurve =
    (amount * state.virtualSolReserves) / (state.virtualTokenReserves - amount) +
    1n;
  const solIn =
    (solToCurve * (BPS_DENOM + BigInt(feeBps)) + BPS_DENOM - 1n) / BPS_DENOM;
  return { solIn, feePaid: solIn - solToCurve };
}

export function curveSellTokensForSol(
  state: BondingCurveState,
  tokensIn: bigint,
  feeBps: number,
): { solOut: bigint; feePaid: bigint } {
  if (tokensIn <= 0n || state.virtualTokenReserves === 0n) {
    return { solOut: 0n, feePaid: 0n };
  }
  const gross =
    (tokensIn * state.virtualSolReserves) /
    (state.virtualTokenReserves + tokensIn);
  const feePaid = (gross * BigInt(feeBps)) / BPS_DENOM;
  const solOut = minBig(gross - feePaid, state.realSolReserves);
  return { solOut, feePaid };
}

export function curveSpotLamportsPerToken(state: BondingCurveState): number {
  if (state.virtualTokenReserves === 0n) return Infinity;
  return Number(state.virtualSolReserves) / Number(state.virtualTokenReserves);
}
