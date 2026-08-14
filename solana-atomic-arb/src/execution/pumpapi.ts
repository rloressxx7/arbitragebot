/**
 * pumpapi is DATA ONLY.
 *
 * The websocket stream (see discovery/stream.ts) overlays live pool ticks.
 * This module does NOT build or send buy/sell transactions. Official SDKs
 * own every swap instruction. Calling executePumpApi always refuses.
 */
import type { Connection, Keypair } from "@solana/web3.js";
import type { ArbOpportunity } from "../types.js";

export async function executePumpApi(
  _opp: ArbOpportunity,
  _walletLamports: bigint,
  _opts: { signer: Keypair; connection: Connection },
): Promise<{ ok: boolean; buySig?: string; sellSig?: string; reason?: string }> {
  return {
    ok: false,
    reason: "pumpapi is stream/data only — buy+sell go through official SDKs",
  };
}

export function pumpApiEnabled(): boolean {
  return false;
}
