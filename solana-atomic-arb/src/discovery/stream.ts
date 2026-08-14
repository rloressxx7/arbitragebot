/**
 * pumpapi.io WebSocket — DATA ONLY. No buy, no sell, no privateKey.
 *
 * Same math as the user's Python scanner:
 *   margin = (maxPrice - minPrice) / minPrice
 *   take if margin > STREAM_FEE (default 0.5%)
 *
 * We keep EVERY poolId (not one per venue). Execute still uses official
 * SDKs + live NET>0. Stream mid is the picker, not the send size.
 */
import { PublicKey } from "@solana/web3.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { VenueId, VenueMarket } from "../types.js";
import { WSOL_MINT } from "../constants.js";

const WSOL = WSOL_MINT.toBase58();
const WSOL_ALT = "So11111111111111111111111111111111111111111";

export interface LivePoolTick {
  mint: string;
  poolId: string;
  venue: VenueId | null;
  pool: string;
  price: number;
  tokensInPool: number;
  quoteInPool: number;
  quoteMint?: string;
  ts: number;
}

/** One stream arb, after the 0.5% fee haircut. */
export interface StreamOpp {
  mint: string;
  quoteMint: string;
  marginBps: number;
  netBps: number;
  minPrice: number;
  minPoolId: string;
  minPoolType: string;
  minVenue: VenueId | null;
  maxPrice: number;
  maxPoolId: string;
  maxPoolType: string;
  maxVenue: VenueId | null;
  pools: LivePoolTick[];
}

const byPool = new Map<string, LivePoolTick>();
/** mint → poolId → tick  (Python: token_pools[mint][pool_id]) */
const poolsByMint = new Map<string, Map<string, LivePoolTick>>();
/** mint → venue → fattest tick (compat for streamMarketsForMint) */
const byMintVenue = new Map<string, LivePoolTick>();
const byMint = new Map<string, Map<VenueId, LivePoolTick>>();

const POOL_TIMEOUT_MS = 45_000;

let onHot: ((mint: string) => void) | undefined;
let onDiscover: ((mint: string, venues: VenueId[]) => void) | undefined;

export function streamFeeBps(): number {
  return config.streamFeeBps;
}

/** Take if stream mid is strictly above the 0.5% fee. */
export function streamTake(marginBps: number, feeBps = streamFeeBps()): boolean {
  return marginBps > feeBps;
}

export function liveTickForPool(poolId: string): LivePoolTick | undefined {
  return byPool.get(poolId);
}

export function liveTickForMintVenue(
  mint: string,
  venue: VenueId,
): LivePoolTick | undefined {
  return byMintVenue.get(`${mint}:${venue}`);
}

export function streamVenuesForMint(mint: string): VenueId[] {
  const m = byMint.get(mint);
  return m ? [...m.keys()] : [];
}

export function streamTicksForMint(mint: string): LivePoolTick[] {
  cleanStaleMint(mint);
  const bag = poolsByMint.get(mint);
  return bag ? [...bag.values()] : [];
}

export function streamMarketsForMint(mint: string): Partial<Record<VenueId, VenueMarket>> {
  const m = byMint.get(mint);
  const out: Partial<Record<VenueId, VenueMarket>> = {};
  if (!m) return out;
  for (const [venue, t] of m) {
    if (!t.poolId || t.price <= 0) continue;
    try {
      out[venue] = {
        pairAddress: new PublicKey(t.poolId),
        priceNative: t.price,
        liquidityQuote:
          t.quoteInPool > 0 ? t.quoteInPool : Math.max(0.05, t.price * t.tokensInPool),
        volumeH1: 0,
      };
    } catch {
      /* bad poolId */
    }
  }
  return out;
}

export function mapPool(pool: string): VenueId | null {
  const p = (pool || "").toLowerCase();
  if (p === "pump" || p === "pump.fun" || p === "pumpfun") return "pumpfun";
  if (p === "pump-amm" || p === "pumpswap" || p === "pump.fun amm") return "pumpswap";
  if (p === "raydium-cpmm" || p === "raydium-clmm" || p === "raydium" || p === "raydium-amm") {
    return "raydium";
  }
  if (p === "raydium-launchpad") return "raydium";
  if (p.includes("dlmm") || p === "meteora-dlmm") return "meteora-dlmm";
  if (p.includes("damm-v2") || p === "meteora-damm-v2" || p === "cp-amm" || p === "cpamm") {
    return "meteora-damm-v2";
  }
  if (p.includes("damm-v1") || p === "meteora-damm-v1") return "meteora-damm-v2";
  if (p === "meteora-launchpad") return "meteora-damm-v2";
  return null;
}

function isSolQuote(quoteMint?: string): boolean {
  if (!quoteMint) return true;
  const q = quoteMint;
  return q === WSOL || q === WSOL_ALT || q.startsWith("So1111111111111111111111111111111111111111");
}

function cleanStaleMint(mint: string) {
  const bag = poolsByMint.get(mint);
  if (!bag) return;
  const now = Date.now();
  for (const [id, t] of bag) {
    if (now - t.ts > POOL_TIMEOUT_MS) {
      bag.delete(id);
      byPool.delete(id);
    }
  }
  if (bag.size === 0) {
    poolsByMint.delete(mint);
    byMint.delete(mint);
  } else {
    const venues = new Map<VenueId, LivePoolTick>();
    for (const t of bag.values()) {
      if (!t.venue) continue;
      const prev = venues.get(t.venue);
      if (!prev || t.quoteInPool >= prev.quoteInPool) venues.set(t.venue, t);
    }
    byMint.set(mint, venues);
    for (const [v, t] of venues) byMintVenue.set(`${mint}:${v}`, t);
  }
}

export function cleanStalePools() {
  for (const mint of [...poolsByMint.keys()]) cleanStaleMint(mint);
}

/**
 * Python analyze_arbitrage: group by quoteMint, sort price, take max-min.
 * Fee = STREAM_FEE_BPS (0.5%). Take only if remaining net > 0.
 */
export function analyzeStreamArb(mint: string): StreamOpp | null {
  cleanStaleMint(mint);
  const bag = poolsByMint.get(mint);
  if (!bag || bag.size < 2) return null;

  const byQuote = new Map<string, LivePoolTick[]>();
  for (const t of bag.values()) {
    if (!(t.price > 0)) continue;
    const q = t.quoteMint && t.quoteMint.length ? t.quoteMint : WSOL;
    const list = byQuote.get(q) ?? [];
    list.push(t);
    byQuote.set(q, list);
  }

  let best: StreamOpp | null = null;
  const fee = streamFeeBps();

  for (const [quote, list] of byQuote) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.price - b.price);
    const minT = sorted[0]!;
    const maxT = sorted[sorted.length - 1]!;
    if (!(minT.price > 0) || maxT.price <= minT.price) continue;
    const marginBps = ((maxT.price - minT.price) / minT.price) * 10_000;
    if (!Number.isFinite(marginBps)) continue;
    if (!streamTake(marginBps, fee)) continue;
    const netBps = marginBps - fee;
    if (!best || netBps > best.netBps) {
      best = {
        mint,
        quoteMint: quote,
        marginBps,
        netBps,
        minPrice: minT.price,
        minPoolId: minT.poolId,
        minPoolType: minT.pool,
        minVenue: minT.venue,
        maxPrice: maxT.price,
        maxPoolId: maxT.poolId,
        maxPoolType: maxT.pool,
        maxVenue: maxT.venue,
        pools: sorted,
      };
    }
  }
  return best;
}

export function allStreamOpps(): StreamOpp[] {
  cleanStalePools();
  const out: StreamOpp[] = [];
  for (const mint of poolsByMint.keys()) {
    const o = analyzeStreamArb(mint);
    if (o) out.push(o);
  }
  out.sort((a, b) => b.netBps - a.netBps);
  return out;
}

let streamEvents = 0;
let streamParseFail = 0;
let streamStored = 0;

export function streamStats() {
  return {
    events: streamEvents,
    parseFail: streamParseFail,
    stored: streamStored,
    mints: poolsByMint.size,
    pools: byPool.size,
    hits: allStreamOpps().length,
  };
}

/**
 * PumpAPI sends BINARY frames (see their Rust example).
 * Node global WebSocket → Blob → String(blob) = "[object Blob]" → 0 signals.
 * `ws` gives a Buffer; JSON.parse(buffer) works.
 */
export function decodePumpApiFrame(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    const v = data as ArrayBufferView;
    return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.map((x) => (Buffer.isBuffer(x) ? x : Buffer.from(String(x)))),
    ).toString("utf8");
  }
  return String(data);
}

function ingest(ev: Record<string, unknown>, watch: Set<string>) {
  // Python: if mint and poolId and price is not None — no venue/SOL filter.
  const action = String(ev.action ?? ev.txType ?? "");
  if (action === "transfer" || action === "claimCashback" || action === "claimCreatorFees") {
    return;
  }
  const mint = String(ev.mint ?? "");
  if (!mint || mint === WSOL || mint === WSOL_ALT) return;
  const poolId = String(ev.poolId ?? ev.pool_id ?? "");
  if (!poolId) return;
  const priceRaw = ev.price;
  if (priceRaw === undefined || priceRaw === null || priceRaw === "") return;
  const price = Number(priceRaw);
  if (!Number.isFinite(price) || price <= 0) return;

  const venue = mapPool(String(ev.pool ?? ev.poolType ?? ev.dex ?? ""));
  const tokensInPool = Number(ev.tokensInPool ?? ev.vTokensInBondingCurve ?? 0);
  let quoteInPool = Number(ev.quoteInPool ?? ev.vQuoteInBondingCurve ?? ev.vSolInBondingCurve ?? 0);
  if (!(quoteInPool > 0) && price > 0 && tokensInPool > 0) {
    quoteInPool = price * tokensInPool;
  }

  const tick: LivePoolTick = {
    mint,
    poolId,
    venue,
    pool: String(ev.pool ?? ""),
    price: price > 0 ? price : 0,
    tokensInPool,
    quoteInPool,
    quoteMint: isSolQuote(ev.quoteMint ? String(ev.quoteMint) : undefined)
      ? WSOL
      : ev.quoteMint
        ? String(ev.quoteMint)
        : WSOL,
    ts: Date.now(),
  };
  byPool.set(poolId, tick);
  streamStored++;

  let poolBag = poolsByMint.get(mint);
  if (!poolBag) {
    poolBag = new Map();
    poolsByMint.set(mint, poolBag);
  }
  poolBag.set(poolId, tick);

  let bag = byMint.get(mint);
  if (!bag) {
    bag = new Map();
    byMint.set(mint, bag);
  }
  if (venue) {
    const prev = bag.get(venue);
    if (!prev || tick.quoteInPool >= prev.quoteInPool * 0.5) bag.set(venue, tick);
    byMintVenue.set(`${mint}:${venue}`, bag.get(venue)!);
  }

  const venues = [...bag.keys()];
  const hit = poolBag.size >= 2 ? analyzeStreamArb(mint) : null;
  if (hit || venues.length >= 2) {
    onDiscover?.(mint, venues);
    onHot?.(mint);
  } else if (watch.has(mint)) {
    onHot?.(mint);
  }
}

export function startPumpApiStream(
  getMints: () => Set<string>,
  onTick?: (mint: string) => void,
  onNew?: (mint: string, venues: VenueId[]) => void,
): void {
  const url = process.env.PUMPAPI_STREAM_URL?.trim() || "wss://stream.pumpapi.io/";
  const off = ["0", "false", "no", "off"].includes(
    (process.env.PUMPAPI_STREAM ?? "true").toLowerCase(),
  );
  onHot = onTick;
  onDiscover = onNew;
  if (off) {
    log.info("pumpapi stream disabled");
    return;
  }

  let delay = 1_000;
  const connect = async () => {
    let WsCtor: typeof import("ws").default;
    try {
      const mod = await import("ws");
      WsCtor = mod.default;
    } catch (e) {
      log.error("WS-BINARY-GO FAIL — npm install ws", String(e));
      return;
    }
    let socket: InstanceType<typeof WsCtor>;
    try {
      socket = new WsCtor(url);
    } catch (e) {
      log.warn("pumpapi stream connect threw", String(e));
      setTimeout(() => void connect(), delay);
      delay = Math.min(30_000, delay * 2);
      return;
    }
    socket.on("open", () => {
      delay = 1_000;
      log.info("pumpapi stream connected", { note: "WS-BINARY-GO" });
    });
    socket.on("message", (data) => {
      try {
        const text = decodePumpApiFrame(data);
        const json: unknown = JSON.parse(text);
        const list = Array.isArray(json)
          ? json
          : json &&
              typeof json === "object" &&
              Array.isArray((json as { data?: unknown }).data)
            ? (json as { data: unknown[] }).data
            : [json];
        for (const item of list) {
          if (item && typeof item === "object") {
            ingest(item as Record<string, unknown>, getMints());
          }
          streamEvents++;
        }
        if (streamEvents > 0 && streamEvents % 1_000 === 0) {
          log.info("pumpapi stream", streamStats());
        }
      } catch {
        streamParseFail++;
      }
    });
    socket.on("close", () => {
      log.warn("pumpapi stream closed — reconnecting", { delay, ...streamStats() });
      setTimeout(() => void connect(), delay);
      delay = Math.min(30_000, Math.floor(delay * 1.6));
    });
    socket.on("error", () => {
      try {
        socket.close();
      } catch {
        /* already dead */
      }
    });
  };
  void connect();

  setTimeout(() => {
    if (streamEvents === 0) {
      log.error("STREAM DEAD events=0 — npm install ws  then restart", streamStats());
    } else {
      log.info("STREAM LIVE", streamStats());
    }
  }, 5_000);
  setInterval(() => {
    log.info("pumpapi stream", streamStats());
  }, 2_000);
}

/** Test-only. */
export function __resetStream() {
  byPool.clear();
  poolsByMint.clear();
  byMintVenue.clear();
  byMint.clear();
  streamEvents = 0;
  streamParseFail = 0;
  streamStored = 0;
}

export function __ingestStreamEvent(ev: Record<string, unknown>) {
  ingest(ev, new Set());
}
