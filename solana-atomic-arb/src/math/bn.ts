export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
export function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  if (d === 0n) throw new Error("division by zero");
  return (a * b) / d;
}

export function mulDivUp(a: bigint, b: bigint, d: bigint): bigint {
  if (d === 0n) throw new Error("division by zero");
  return (a * b + d - 1n) / d;
}

export function applyBpsDown(amount: bigint, bps: bigint, denom = 10_000n): bigint {
  return (amount * (denom - bps)) / denom;
}

export function applyBpsUp(amount: bigint, bps: bigint, denom = 10_000n): bigint {
  return (amount * (denom + bps) + denom - 1n) / denom;
}

export function bpsOf(amount: bigint, bps: number, denom = 10_000n): bigint {
  if (bps <= 0) return 0n;
  return (amount * BigInt(Math.floor(bps)) + denom - 1n) / denom;
}

/** Clamp a number into [lo, hi]. */
export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
