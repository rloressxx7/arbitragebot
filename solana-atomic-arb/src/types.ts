import type { PublicKey, TransactionInstruction } from "@solana/web3.js";

export type VenueId =
  | "pumpfun"
  | "pumpswap"
  | "meteora-dlmm"
  | "meteora-damm-v2"
  | "raydium";

export type Side = "buy" | "sell";

export interface TokenMeta {
  mint: PublicKey;
  decimals: number;
  tokenProgram: PublicKey;
  hasTransferFee: boolean;
  /** Token-2022 transfer-hook — extra remaining accounts, we skip. */
  hasTransferHook?: boolean;
  symbol?: string;
}

export interface Quote {
  venue: VenueId;
  side: Side;
  amountIn: bigint;
  amountOut: bigint;
  /** Venue protocol + LP + creator fees, in quote (lamports) terms. */
  venueFeeLamports: bigint;
  priceImpactBps: number;
  /** Extra accounts / bin arrays the execution path will need. */
  meta?: Record<string, unknown>;
}

export interface PoolRef {
  venue: VenueId;
  address: PublicKey;
  mint: PublicKey;
  quoteMint: PublicKey;
  /** Approximate quote reserve in lamports (SOL/WSOL). */
  quoteReserve: bigint;
  /** Approximate base reserve in raw token units. */
  baseReserve: bigint;
  feeBps: number;
  extra: Record<string, unknown>;
}

export interface ArbOpportunity {
  mint: PublicKey;
  symbol: string;
  buy: PoolRef;
  sell: PoolRef;
  solIn: bigint;
  tokens: bigint;
  solOut: bigint;
  venueFees: bigint;
  networkFees: bigint;
  jitoTip: bigint;
  /** solOut - solIn - venueFees(already in quotes) - network - tip */
  netProfit: bigint;
  buyQuote: Quote;
  sellQuote: Quote;
  minTokenOut?: bigint;
  minSolOut?: bigint;
  quotedAt?: number;
  spreadBps?: number;
  /** Python stream board: buy cheapest pool, sell dearest. Do not flip. */
  fromStream?: boolean;
}

export interface BuiltArb {
  ixs: TransactionInstruction[];
  opportunity: ArbOpportunity;
  /** Lamports that must remain in the wallet after the tx (profit floor). */
  minEndLamports: bigint;
  wrapLamports: bigint;
  createdTokenAta: boolean;
  createdWsolAta: boolean;
  cuLimit: number;
  cuPrice: number;
}

export interface SimResult {
  ok: boolean;
  logs: string[];
  unitsConsumed: number;
  solDelta: bigint;
  err?: string;
}

export interface EngineStats {
  startedAt: number;
  scans: number;
  candidates: number;
  gated: number;
  simulated: number;
  simFailed: number;
  sent: number;
  landed: number;
  reverted: number;
  realizedProfit: bigint;
}

export interface VenueMarket {
  pairAddress: PublicKey;
  priceNative: number;
  liquidityQuote: number;
  volumeH1?: number;
}
