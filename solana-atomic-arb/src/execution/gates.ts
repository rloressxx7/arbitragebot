import { config, sol } from "../config.js";
import type { ChainedEval } from "../math/profit.js";

export interface SendGate {
  ok: boolean;
  reason?: string;
}

/**
 * Hard economic gate. A red or stale or absurd quote NEVER leaves the wallet.
 * "send even if red" is intentionally not an option.
 */
export function shouldSend(ev: ChainedEval): SendGate {
  if (ev.skipReason) return { ok: false, reason: ev.skipReason };
  if (ev.suspicious) {
    return { ok: false, reason: `suspicious spread ${ev.spreadBps}bps` };
  }
  if (ev.tokens <= 0n) return { ok: false, reason: "tokens=0" };
  if (ev.solOut <= 0n) return { ok: false, reason: "solOut=0" };
  if (ev.solIn <= 0n) return { ok: false, reason: "solIn=0" };
  if (ev.netProfit <= 0n) {
    return { ok: false, reason: `red NET ${sol(ev.netProfit)}` };
  }
  if (ev.netProfit < config.minProfitLamports) {
    return {
      ok: false,
      reason: `NET ${sol(ev.netProfit)} < MIN_PROFIT ${sol(config.minProfitLamports)}`,
    };
  }
  if (ev.minSolOut < ev.solIn) {
    return { ok: false, reason: "minSolOut < solIn" };
  }
  const age = Date.now() - ev.quotedAt;
  if (age > config.quoteMaxAgeMs) {
    return { ok: false, reason: `stale quote ${age}ms` };
  }
  return { ok: true };
}
