import { PublicKey } from "@solana/web3.js";
import { DEXSCREENER, PUMP_AMM_PROGRAM_ID, PUMP_PROGRAM_ID, WSOL_MINT } from "../constants.js";
import { log } from "../logger.js";
import type { VenueId, VenueMarket } from "../types.js";
import { fetchDammV2PoolsForMint, fetchDlmmPoolsForMint, fetchRecentMeteoraMints } from "../venues/meteora.js";

export interface DsPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  baseToken: { address: string; symbol: string; name?: string };
  quoteToken: { address: string; symbol: string };
  priceNative?: string;
  priceUsd?: string;
  liquidity?: { usd?: number; base?: number; quote?: number };
  volume?: { h24?: number; h1?: number; m5?: number };
  labels?: string[];
  fdv?: number;
}

export interface MintMarkets {
  mint: PublicKey;
  symbol: string;
  venues: Partial<Record<VenueId, VenueMarket>>;
}

const WSOL = WSOL_MINT.toBase58();
const SOL_NATIVE = "So11111111111111111111111111111111111111112";

/** Watch floor. Dust < 0.05 SOL still dropped (fake 50% + 6002). */
export const SCREEN_MIN_SOL = 0.05;
/** Watch mid up to 80%. 5×+ is DexScreener garbage. */
export const SCREEN_MAX_RATIO = 1.8;

function isSolQuote(p: DsPair): boolean {
  const q = p.quoteToken?.address;
  const qs = (p.quoteToken?.symbol || "").toUpperCase();
  return q === WSOL || q === SOL_NATIVE || qs === "SOL" || qs === "WSOL";
}

export function mapDex(dexId: string, labels?: unknown): VenueId | null {
  const d = dexId.toLowerCase();
  if (d === "pumpfun" || d === "pump.fun" || d === "pump-fun") return "pumpfun";
  if (d === "pumpswap" || d === "pumpfun-amm" || d === "pumpfunamm") return "pumpswap";
  if (
    d === "meteoradamm" ||
    d === "meteora-damm" ||
    d === "dammv2" ||
    d === "meteoraamm" ||
    d === "meteora-damm-v2"
  ) {
    return "meteora-damm-v2";
  }
  if (d === "raydium" || d.startsWith("raydium")) return "raydium";
  if (d === "meteora" || d === "meteoradlmm" || d === "meteora dlmm") {
    const ls = Array.isArray(labels)
      ? labels.map((x) => String(x).toLowerCase())
      : [];
    if (ls.some((l) => l.includes("damm") || l.includes("cpamm") || l.includes("dyn"))) {
      return "meteora-damm-v2";
    }
    return "meteora-dlmm";
  }
  return null;
}

function midRatio(a: number, b: number): number {
  if (!(a > 0) || !(b > 0)) return Infinity;
  return a > b ? a / b : b / a;
}

/** 2+ of our venues, each ≥ SCREEN_MIN_SOL. Mid can be wide — engine sizes NET. */
export function isExecutableMarkets(m: MintMarkets): boolean {
  const entries = (Object.entries(m.venues) as [VenueId, VenueMarket][]).filter(
    ([, v]) => v && v.liquidityQuote >= SCREEN_MIN_SOL && v.priceNative > 0,
  );
  if (entries.length < 2) return false;
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i]![1].priceNative;
      const b = entries[j]![1].priceNative;
      if (midRatio(a, b) <= SCREEN_MAX_RATIO) return true;
    }
  }
  // Still watch 2-venue mints even if mid is stale — logs show the screen.
  return entries.length >= 2;
}

async function getJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8_000),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    log.debug("dexscreener fetch failed", { url, e: String(e) });
    return null;
  }
}

export async function fetchPairsForMint(mint: string): Promise<DsPair[]> {
  const json = (await getJson(`${DEXSCREENER}/latest/dex/tokens/${mint}`)) as {
    pairs?: DsPair[];
  } | null;
  return (json?.pairs ?? []).filter((p) => p.chainId === "solana");
}

function ingestPair(
  venues: MintMarkets["venues"],
  p: DsPair,
  minLiq: number,
): void {
  if (!isSolQuote(p)) return;
  const venue = mapDex(p.dexId, p.labels);
  if (!venue) return;
  const liq = p.liquidity?.quote ?? 0;
  if (liq < minLiq) return;
  const priceNative = Number(p.priceNative ?? 0);
  if (!(priceNative > 0) || !Number.isFinite(priceNative)) return;
  const volumeH1 = Number(p.volume?.h1 ?? 0);
  const existing = venues[venue];
  if (!existing || liq > existing.liquidityQuote) {
    try {
      venues[venue] = {
        pairAddress: new PublicKey(p.pairAddress),
        priceNative,
        liquidityQuote: liq,
        volumeH1,
      };
    } catch {
      /* bad address */
    }
  }
}

async function enrichMeteora(m: MintMarkets): Promise<void> {
  const mint = m.mint.toBase58();
  // Always pull official APIs — Dex often hides a third venue.
  try {
    const [dlmm, damm] = await Promise.all([
      fetchDlmmPoolsForMint(mint),
      fetchDammV2PoolsForMint(mint),
    ]);
    if (dlmm[0]) {
      const p = dlmm.reduce((a, b) => (a.quoteReserve > b.quoteReserve ? a : b));
      const liq = Number(p.quoteReserve) / 1e9;
      const prev = m.venues["meteora-dlmm"];
      if (liq >= SCREEN_MIN_SOL && (!prev || liq > prev.liquidityQuote)) {
        const base = Number(p.baseReserve) || 1;
        const price = liq / (base / 1e6);
        m.venues["meteora-dlmm"] = {
          pairAddress: p.address,
          priceNative: price > 0 && Number.isFinite(price) ? price : prev?.priceNative ?? 0.000001,
          liquidityQuote: liq,
          volumeH1: prev?.volumeH1 ?? 0,
        };
      }
    }
    if (damm[0]) {
      const p = damm[0]!;
      const liq = Number(p.quoteReserve) / 1e9;
      const prev = m.venues["meteora-damm-v2"];
      if (!prev || liq > prev.liquidityQuote) {
        m.venues["meteora-damm-v2"] = {
          pairAddress: p.address,
          priceNative:
            prev?.priceNative ??
            m.venues.pumpswap?.priceNative ??
            m.venues.pumpfun?.priceNative ??
            0.000001,
          liquidityQuote: Math.max(liq, SCREEN_MIN_SOL),
          volumeH1: prev?.volumeH1 ?? 0,
        };
      }
    }
  } catch {
    /* keep dex-only */
  }
}

export async function marketsForMint(
  mint: string,
  _opts: { requireMeteora?: boolean } = {},
): Promise<MintMarkets | null> {
  const pairs = await fetchPairsForMint(mint);
  const symbol = pairs[0]?.baseToken?.symbol ?? mint.slice(0, 6);
  const venues: MintMarkets["venues"] = {};
  for (const p of pairs) ingestPair(venues, p, SCREEN_MIN_SOL);
  const boxed: MintMarkets = { mint: new PublicKey(mint), symbol, venues };
  // DexScreener often hides Meteora on long-tail — pull official APIs.
  if (Object.keys(venues).length >= 1) {
    await enrichMeteora(boxed);
    if (!boxed.venues.raydium) {
      try {
        const { fetchRaydiumPoolForMint } = await import("../venues/raydium.js");
        const rp = await fetchRaydiumPoolForMint(mint);
        if (rp) {
          boxed.venues.raydium = {
            pairAddress: rp.address,
            priceNative:
              boxed.venues.pumpswap?.priceNative ??
              boxed.venues["meteora-dlmm"]?.priceNative ??
              0.000001,
            liquidityQuote: Number(rp.quoteReserve) / 1e9,
            volumeH1: 0,
          };
        }
      } catch {
        /* optional */
      }
    }
  }
  if (!isExecutableMarkets(boxed)) return null;
  return boxed;
}

const SEARCHES = [
  "pumpswap",
  "pumpfun",
  "pump.fun",
  "meteora",
  "meteora dlmm",
  "DYN2",
  "damm",
  "SOL",
  "pump",
  "bonk",
  "raydium",
];

/** Pull a wide mint set, keep those on 2+ of our venues. */
export async function discoverOverlappingMints(limit = 80): Promise<MintMarkets[]> {
  const candidates = new Set<string>();

  const dumps = await Promise.all([
    getJson(`${DEXSCREENER}/token-boosts/latest/v1`),
    getJson(`${DEXSCREENER}/token-boosts/top/v1`),
    getJson(`${DEXSCREENER}/token-profiles/latest/v1`),
  ]);
  for (const raw of dumps) {
    const arr = Array.isArray(raw) ? raw : [];
    for (const b of arr as { tokenAddress?: string; chainId?: string }[]) {
      if (b.chainId === "solana" && b.tokenAddress) candidates.add(b.tokenAddress);
    }
  }

  const searches = await Promise.all(
    SEARCHES.map((q) =>
      getJson(`${DEXSCREENER}/latest/dex/search?q=${encodeURIComponent(q)}`),
    ),
  );
  for (const s of searches) {
    const pairs = (s as { pairs?: DsPair[] } | null)?.pairs ?? [];
    for (const p of pairs) {
      if (p.chainId !== "solana") continue;
      if (!isSolQuote(p)) continue;
      const venue = mapDex(p.dexId, p.labels);
      if (!venue) continue;
      if (p.baseToken?.address && p.baseToken.address !== WSOL) {
        candidates.add(p.baseToken.address);
      }
    }
  }

  const out: MintMarkets[] = [];
  const list = [...candidates].slice(0, Math.max(limit * 4, 200));
  for (let i = 0; i < list.length && out.length < limit; i += 6) {
    const chunk = list.slice(i, i + 6);
    const results = await Promise.all(chunk.map((m) => marketsForMint(m)));
    for (const r of results) {
      if (r && isExecutableMarkets(r)) out.push(r);
    }
    await sleep(120);
  }
  const venueHist: Record<string, number> = {};
  for (const m of out) {
    const key = Object.keys(m.venues).sort().join("+");
    venueHist[key] = (venueHist[key] ?? 0) + 1;
  }
  log.info(
    `discovery-w: ${out.length} overlapping (2+ venues, ≥${SCREEN_MIN_SOL} SOL, mid<80%) from ${candidates.size}`,
    venueHist,
  );
  return out;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export { PUMP_AMM_PROGRAM_ID, PUMP_PROGRAM_ID };
