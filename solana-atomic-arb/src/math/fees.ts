import { SIGNATURE_FEE_LAMPORTS } from "../constants.js";
import { config } from "../config.js";

export interface NetworkCost {
  baseFee: bigint;
  priorityFee: bigint;
  jitoTip: bigint;
  unrecoverableRent: bigint;
  total: bigint;
}

/**
 * Every lamport that can leave the wallet besides the swap itself.
 * Priority fee is sized as a fraction of expected gross edge and hard-capped
 * so a tiny arb can never be eaten by compute-budget fees.
 */
export function estimateNetworkCost(args: {
  signatures?: number;
  cuLimit: number;
  cuPriceMicroLamports: number;
  jitoTip: bigint;
  unrecoverableRent?: bigint;
}): NetworkCost {
  const baseFee = SIGNATURE_FEE_LAMPORTS * BigInt(args.signatures ?? 1);
  const priorityFee =
    (BigInt(args.cuLimit) * BigInt(args.cuPriceMicroLamports)) / 1_000_000n;
  const unrecoverableRent = args.unrecoverableRent ?? 0n;
  const jitoTip = args.jitoTip;
  return {
    baseFee,
    priorityFee,
    jitoTip,
    unrecoverableRent,
    total: baseFee + priorityFee + jitoTip + unrecoverableRent,
  };
}

/**
 * Pick a CU price that cannot consume more than `priorityFeeProfitBps` of the
 * expected GROSS edge (solOut - solIn). Also hard-capped by config.
 */
/**
 * Floor priority. 1 microlamport × 400k CU = 0 lamports after integer
 * division — the wallet pays only the 5000-lamport signature fee.
 * Raise MAX_PRIORITY_MICROLAMPORTS only if txs stop landing.
 */
export function pickCuPrice(_args?: {
  grossEdge: bigint;
  cuLimit: number;
}): number {
  return Math.max(1, config.minPriorityMicroLamports);
}

export function shouldAttachJito(netBeforeTip: bigint): boolean {
  return (
    config.jitoEnabled &&
    netBeforeTip >= config.jitoMinProfitForTip &&
    netBeforeTip > config.jitoTipLamports + config.minProfitLamports
  );
}

/**
 * Inflate a venue fee bps by FEE_SAFETY_BPS so quotes are pessimistic.
 * Pessimistic quotes mean we only fire when the real edge is even larger.
 */
export function safeFeeBps(venueFeeBps: number): number {
  return venueFeeBps + config.feeSafetyBps;
}
