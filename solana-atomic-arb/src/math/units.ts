import { LAMPORTS_PER_SOL } from "../constants.js";

/** Format raw integer units with `decimals` (log/UI only). Never used in math. */
export function formatUnits(raw: bigint, decimals: number): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  const s = frac.length ? `${whole}.${frac}` : `${whole.toString()}`;
  return neg ? `-${s}` : s;
}

export function parseUnits(s: string, decimals: number): bigint {
  const t = s.trim();
  const neg = t.startsWith("-");
  const [w, f = ""] = (neg ? t.slice(1) : t).split(".");
  const frac = (f + "0".repeat(decimals)).slice(0, decimals);
  const raw = BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt(frac || "0");
  return neg ? -raw : raw;
}

export function formatSol(lamports: bigint): string {
  return formatUnits(lamports, 9);
}

/** Mid spread in bps from raw reserves. Decimals cancel (same mint). */
export function reserveSpreadBps(
  buyQuote: bigint,
  buyBase: bigint,
  sellQuote: bigint,
  sellBase: bigint,
): number {
  if (buyQuote <= 0n || buyBase <= 0n || sellQuote <= 0n || sellBase <= 0n) {
    return -9999;
  }
  // price = quote/base. spread = sell/buy - 1 = (sq*bb)/(bq*sb) - 1
  const num = sellQuote * buyBase;
  const den = buyQuote * sellBase;
  return Number((num * 10_000n) / den - 10_000n);
}

export function isAbsurdSpreadBps(bps: number, cap = 2_500): boolean {
  return !Number.isFinite(bps) || bps > cap || bps < -cap;
}

export { LAMPORTS_PER_SOL };
