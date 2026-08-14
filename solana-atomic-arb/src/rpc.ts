import {
  Connection,
  type Commitment,
  type AccountInfo,
  PublicKey,
} from "@solana/web3.js";
import { config } from "./config.js";
import { log } from "./logger.js";

let cooldownUntil = 0;
let minGapMs = defaultGapMs();
let inFlight: Promise<unknown> = Promise.resolve();
let hits429 = 0;
let last429At = 0;
let multipleBlocked = false;

function defaultGapMs(): number {
  const u = (config.rpcUrl ?? "").toLowerCase();
  if (u.includes("api.mainnet-beta") || u.includes("api.devnet")) return 220;
  if (u.includes("helius") || u.includes("triton") || u.includes("quicknode")) {
    return 100; // ~10 rps serialized — Helius free/dev stays under the cap
  }
  return 70;
}

export function rpcHits429(): number {
  return hits429;
}
export function rpcCooldownMs(): number {
  return Math.max(0, cooldownUntil - Date.now());
}
export function rpcMultipleBlocked(): boolean {
  return multipleBlocked;
}
/** True only if a 429 landed in the last `ms`. Lifetime hits429 must NOT disable DLMM. */
export function rpcRecentlyLimited(ms = 8_000): boolean {
  return last429At > 0 && Date.now() - last429At < ms;
}

export function isRateLimit(e: unknown): boolean {
  const s = String(e);
  return s.includes("429") || s.toLowerCase().includes("too many");
}

export function isHardBlock(e: unknown): boolean {
  const s = String(e);
  return (
    s.includes("403") ||
    s.toLowerCase().includes("request blocked") ||
    s.includes("-32602")
  );
}

/** Call when an SDK 403s outside our wrapper. Never call this on 429. */
export function markRpcBlocked(why = "sdk 403"): void {
  if (!multipleBlocked) {
    multipleBlocked = true;
    log.warn("RPC marked blocked — DLMM execute off, getAccountInfo fallback", {
      why,
    });
  }
}

/** Test-only. */
export function resetRpcState(): void {
  cooldownUntil = 0;
  minGapMs = defaultGapMs();
  hits429 = 0;
  last429At = 0;
  multipleBlocked = false;
  inFlight = Promise.resolve();
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Serialize every RPC read and retry 429. A 429 is NOT a hard block —
 * treating it as one flipped Helius to "dlmm-needs-paid-rpc" after one blip.
 */
export async function rpcCall<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    let attempt = 0;
    for (;;) {
      const wait = cooldownUntil - Date.now();
      if (wait > 0) await sleep(wait);
      if (minGapMs > 0) await sleep(minGapMs);
      try {
        const r = await fn();
        minGapMs = Math.max(40, Math.floor(minGapMs * 0.92));
        return r;
      } catch (e) {
        if (isHardBlock(e)) {
          markRpcBlocked("rpc 403");
          throw e;
        }
        if (isRateLimit(e) && attempt < 4) {
          attempt++;
          hits429++;
          last429At = Date.now();
          minGapMs = Math.min(2_500, Math.max(150, minGapMs * 2));
          cooldownUntil = Date.now() + minGapMs;
          log.debug("RPC 429 retry", { attempt, gapMs: minGapMs });
          continue;
        }
        if (isRateLimit(e)) {
          hits429++;
          last429At = Date.now();
          minGapMs = Math.min(2_500, Math.max(150, minGapMs * 2));
          cooldownUntil = Date.now() + minGapMs;
          log.debug("RPC throttled", {
            gapMs: minGapMs,
            err: String(e).slice(0, 80),
          });
        }
        throw e;
      }
    }
  };
  const next = inFlight.then(run, run);
  inFlight = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const PATCHED = new WeakSet<Connection>();

/**
 * DLMM / DAMM SDKs call Connection directly. Patching the read methods
 * puts those calls on the same 429-retry queue. Do NOT also wrap the
 * same method with rpcCall at the call site (deadlock).
 */
function patchReads(c: Connection): Connection {
  if (PATCHED.has(c)) return c;
  const names = [
    "getAccountInfo",
    "getMultipleAccountsInfo",
    "getSlot",
    "getBlockTime",
    "getLatestBlockhash",
    "getBalance",
    "getSignatureStatuses",
    "simulateTransaction",
    "getAddressLookupTable",
    "getProgramAccounts",
    "getParsedProgramAccounts",
    "getParsedAccountInfo",
  ] as const;
  for (const name of names) {
    const orig = (
      c[name] as unknown as (...a: unknown[]) => Promise<unknown>
    ).bind(c);
    (c as unknown as Record<string, unknown>)[name] = (...args: unknown[]) =>
      rpcCall(() => orig(...args));
  }
  PATCHED.add(c);
  return c;
}

export function makeConnection(commitment: Commitment = "confirmed"): Connection {
  return patchReads(
    new Connection(config.rpcUrl, {
      commitment,
      wsEndpoint: config.rpcWssUrl,
      disableRetryOnRateLimit: true,
      confirmTransactionInitialTimeout: 30_000,
    }),
  );
}

export function makeSendConnection(): Connection {
  const url = config.sendRpcUrl || config.rpcUrl;
  return patchReads(
    new Connection(url, {
      commitment: "confirmed",
      disableRetryOnRateLimit: true,
      confirmTransactionInitialTimeout: 30_000,
    }),
  );
}

export async function getMultiple(
  connection: Connection,
  keys: PublicKey[],
  commitment: Commitment = "confirmed",
): Promise<(AccountInfo<Buffer> | null)[]> {
  if (keys.length === 0) return [];

  const oneByOne = async (): Promise<(AccountInfo<Buffer> | null)[]> => {
    const out: (AccountInfo<Buffer> | null)[] = [];
    for (const k of keys) {
      try {
        out.push(await connection.getAccountInfo(k, commitment));
      } catch {
        out.push(null);
      }
    }
    return out;
  };

  if (multipleBlocked || keys.length === 1) return oneByOne();

  try {
    const res = await connection.getMultipleAccountsInfo(keys, commitment);
    if (!Array.isArray(res)) return keys.map(() => null);
    if (res.length !== keys.length) {
      log.warn("getMultiple length mismatch — aligning", {
        keys: keys.length,
        out: res.length,
      });
      return keys.map((_, i) => (i < res.length ? res[i]! : null));
    }
    return res;
  } catch (e) {
    if (isHardBlock(e) || multipleBlocked) {
      markRpcBlocked("getMultiple 403");
      return oneByOne();
    }
    // 429 already retried inside rpcCall. Don't flip to one-by-one —
    // that multiplies traffic and was the TINYTANK vault/mint miss.
    throw e;
  }
}
