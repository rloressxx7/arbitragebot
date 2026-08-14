import { config } from "../config.js";
import { rpcMultipleBlocked } from "../rpc.js";
import type { ArbOpportunity } from "../types.js";

export function isPublicRpc(url = config.rpcUrl): boolean {
  return (
    url.includes("api.mainnet-beta.solana.com") ||
    url.includes("api.devnet.solana.com")
  );
}

/** DLMM SDK needs getMultipleAccountsInfo — public RPC / 403 blocks it. 429 does not. */
export function dlmmExecBlocked(): boolean {
  return isPublicRpc() || rpcMultipleBlocked();
}

export function usesDlmm(opp: { buy: { venue: string }; sell: { venue: string } }): boolean {
  return opp.buy.venue === "meteora-dlmm" || opp.sell.venue === "meteora-dlmm";
}

/**
 * Rank so fake 20% Dex mids lose to boring 0.4–8% edges on fatter pools.
 * Public RPC: DLMM routes are last (they cannot be built).
 */
export function scoreOpportunity(opp: ArbOpportunity): number {
  const mid = opp.spreadBps ?? 0;
  const thin =
    opp.buy.quoteReserve < opp.sell.quoteReserve
      ? opp.buy.quoteReserve
      : opp.sell.quoteReserve;
  let s = 0;
  if (mid >= 15 && mid <= 800) s += 2_000;
  else if (mid > 800 && mid <= 1_500) s += 200;
  else if (mid > 1_500) s -= 800;
  if (thin >= 1_000_000_000n) s += 400;
  else if (thin >= 300_000_000n) s += 150;
  if (usesDlmm(opp) && dlmmExecBlocked()) s -= 5_000;
  if (opp.netProfit > 0n) s += Number(opp.netProfit / 10_000n);
  return s;
}

export function pickBest(
  opps: ArbOpportunity[],
  cooled: Set<string>,
): ArbOpportunity | null {
  const open = opps.filter((o) => !cooled.has(o.mint.toBase58()));
  if (!open.length) return null;
  open.sort((a, b) => scoreOpportunity(b) - scoreOpportunity(a));
  return open[0] ?? null;
}
