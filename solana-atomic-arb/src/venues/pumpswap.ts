import {
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  BUY_DISC,
  PUMP_AMM_GLOBAL_CONFIG,
  PUMP_AMM_PROGRAM_ID,
  PUMP_FEE_PROGRAM_ID,
  PUMP_FEE_RECIPIENTS_FALLBACK,
  SELL_DISC,
  WSOL_MINT,
} from "../constants.js";
import type { PoolRef, Quote, TokenMeta } from "../types.js";
import {
  cpmmBuyBaseForQuote,
  cpmmSellBaseForQuote,
  priceImpactBps,
} from "../math/cpmm.js";
import { safeFeeBps } from "../math/fees.js";
import { ata, parseSplAmount, readPubkey, readU64, u64le } from "./common.js";

export interface PumpSwapPoolData {
  poolBump: number;
  index: number;
  creator: PublicKey;
  baseMint: PublicKey;
  quoteMint: PublicKey;
  lpMint: PublicKey;
  poolBaseTokenAccount: PublicKey;
  poolQuoteTokenAccount: PublicKey;
  lpSupply: bigint;
  coinCreator: PublicKey;
}

export function parsePumpSwapPool(data: Buffer): PumpSwapPoolData {
  let o = 8;
  const poolBump = data[o];
  o += 1;
  const index = data.readUInt16LE(o);
  o += 2;
  const creator = readPubkey(data, o);
  o += 32;
  const baseMint = readPubkey(data, o);
  o += 32;
  const quoteMint = readPubkey(data, o);
  o += 32;
  const lpMint = readPubkey(data, o);
  o += 32;
  const poolBaseTokenAccount = readPubkey(data, o);
  o += 32;
  const poolQuoteTokenAccount = readPubkey(data, o);
  o += 32;
  const lpSupply = readU64(data, o);
  o += 8;
  // coin_creator was appended in a later layout; fall back to creator
  let coinCreator = creator;
  if (o + 32 <= data.length) {
    coinCreator = readPubkey(data, o);
  }
  return {
    poolBump,
    index,
    creator,
    baseMint,
    quoteMint,
    lpMint,
    poolBaseTokenAccount,
    poolQuoteTokenAccount,
    lpSupply,
    coinCreator,
  };
}

export function ammEventAuthority(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("__event_authority")],
    PUMP_AMM_PROGRAM_ID,
  )[0];
}

export function ammFeeConfigPda(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("fee_config"), PUMP_AMM_PROGRAM_ID.toBuffer()],
    PUMP_FEE_PROGRAM_ID,
  )[0];
}

export function coinCreatorVaultAuthority(coinCreator: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("creator_vault"), coinCreator.toBuffer()],
    PUMP_AMM_PROGRAM_ID,
  )[0];
}

export function ammGlobalVolume(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("global_volume_accumulator")],
    PUMP_AMM_PROGRAM_ID,
  )[0];
}

export function ammUserVolume(user: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("user_volume_accumulator"), user.toBuffer()],
    PUMP_AMM_PROGRAM_ID,
  )[0];
}

export function quotePumpSwapBuy(solIn: bigint, pool: PoolRef): Quote {
  const fee = safeFeeBps(pool.feeBps);
  const r = cpmmBuyBaseForQuote(solIn, pool.quoteReserve, pool.baseReserve, fee);
  return {
    venue: "pumpswap",
    side: "buy",
    amountIn: solIn,
    amountOut: r.baseOut,
    venueFeeLamports: r.feePaid,
    priceImpactBps: priceImpactBps(solIn, pool.quoteReserve),
  };
}

export function quotePumpSwapSell(tokensIn: bigint, pool: PoolRef): Quote {
  const fee = safeFeeBps(pool.feeBps);
  const r = cpmmSellBaseForQuote(
    tokensIn,
    pool.quoteReserve,
    pool.baseReserve,
    fee,
  );
  return {
    venue: "pumpswap",
    side: "sell",
    amountIn: tokensIn,
    amountOut: r.quoteOut,
    venueFeeLamports: r.feePaid,
    priceImpactBps: priceImpactBps(tokensIn, pool.baseReserve),
  };
}

interface SwapIxArgs {
  pool: PublicKey;
  data: PumpSwapPoolData;
  user: PublicKey;
  token: TokenMeta;
  feeRecipient: PublicKey;
  baseReserve: bigint;
  quoteReserve: bigint;
}

function swapAccounts(a: SwapIxArgs, forBuy: boolean) {
  const quoteProgram = TOKEN_PROGRAM_ID;
  const userBase = ata(a.data.baseMint, a.user, a.token.tokenProgram);
  const userQuote = ata(a.data.quoteMint, a.user, quoteProgram);
  const protocolFeeAta = getAssociatedTokenAddressSync(
    a.data.quoteMint,
    a.feeRecipient,
    true,
    quoteProgram,
  );
  const creatorAuth = coinCreatorVaultAuthority(a.data.coinCreator);
  const creatorAta = getAssociatedTokenAddressSync(
    a.data.quoteMint,
    creatorAuth,
    true,
    quoteProgram,
  );
  const keys = [
    { pubkey: a.pool, isSigner: false, isWritable: true },
    { pubkey: a.user, isSigner: true, isWritable: true },
    { pubkey: PUMP_AMM_GLOBAL_CONFIG, isSigner: false, isWritable: false },
    { pubkey: a.data.baseMint, isSigner: false, isWritable: false },
    { pubkey: a.data.quoteMint, isSigner: false, isWritable: false },
    { pubkey: userBase, isSigner: false, isWritable: true },
    { pubkey: userQuote, isSigner: false, isWritable: true },
    { pubkey: a.data.poolBaseTokenAccount, isSigner: false, isWritable: true },
    { pubkey: a.data.poolQuoteTokenAccount, isSigner: false, isWritable: true },
    { pubkey: a.feeRecipient, isSigner: false, isWritable: false },
    { pubkey: protocolFeeAta, isSigner: false, isWritable: true },
    { pubkey: a.token.tokenProgram, isSigner: false, isWritable: false },
    { pubkey: quoteProgram, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: ammEventAuthority(), isSigner: false, isWritable: false },
    { pubkey: PUMP_AMM_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: creatorAta, isSigner: false, isWritable: true },
    { pubkey: creatorAuth, isSigner: false, isWritable: false },
  ];
  if (forBuy) {
    keys.push(
      { pubkey: ammGlobalVolume(), isSigner: false, isWritable: false },
      { pubkey: ammUserVolume(a.user), isSigner: false, isWritable: true },
    );
  }
  keys.push(
    { pubkey: ammFeeConfigPda(), isSigner: false, isWritable: false },
    { pubkey: PUMP_FEE_PROGRAM_ID, isSigner: false, isWritable: false },
  );
  return keys;
}

export function buildPumpSwapBuyIx(
  a: SwapIxArgs & { baseAmountOut: bigint; maxQuoteIn: bigint },
): TransactionInstruction {
  const keys = swapAccounts(a, true);
  const data = Buffer.concat([
    BUY_DISC,
    u64le(a.baseAmountOut),
    u64le(a.maxQuoteIn),
    Buffer.from([1]), // track_volume = true
  ]);
  return new TransactionInstruction({
    programId: PUMP_AMM_PROGRAM_ID,
    keys,
    data,
  });
}

export function buildPumpSwapSellIx(
  a: SwapIxArgs & { baseAmountIn: bigint; minQuoteOut: bigint },
): TransactionInstruction {
  const keys = swapAccounts(a, false);
  const data = Buffer.concat([
    SELL_DISC,
    u64le(a.baseAmountIn),
    u64le(a.minQuoteOut),
  ]);
  return new TransactionInstruction({
    programId: PUMP_AMM_PROGRAM_ID,
    keys,
    data,
  });
}

export function poolFromFetched(
  poolAddress: PublicKey,
  poolAcc: { owner: PublicKey; data: Buffer },
  baseVault: Buffer | null,
  quoteVault: Buffer | null,
  mint: PublicKey,
  feeBps = 30,
): PoolRef | null {
  if (!poolAcc.owner.equals(PUMP_AMM_PROGRAM_ID)) return null;
  let parsed: PumpSwapPoolData;
  try {
    parsed = parsePumpSwapPool(poolAcc.data);
  } catch {
    return null;
  }
  if (!parsed.quoteMint.equals(WSOL_MINT) || !parsed.baseMint.equals(mint)) {
    return null;
  }
  if (!baseVault || !quoteVault) return null;
  const baseReserve = parseSplAmount(baseVault);
  const quoteReserve = parseSplAmount(quoteVault);
  if (baseReserve === 0n || quoteReserve === 0n) return null;
  return {
    venue: "pumpswap",
    address: poolAddress,
    mint,
    quoteMint: WSOL_MINT,
    quoteReserve,
    baseReserve,
    feeBps,
    extra: {
      parsed,
      feeRecipient: PUMP_FEE_RECIPIENTS_FALLBACK[0],
    },
  };
}

export async function loadPumpSwapFromAddress(
  connection: Connection,
  poolAddress: PublicKey,
  mint: PublicKey,
  feeBps = 30,
): Promise<PoolRef | null> {
  const acc = await connection.getAccountInfo(poolAddress, "processed");
  if (!acc || !acc.owner.equals(PUMP_AMM_PROGRAM_ID)) return null;
  const parsed = parsePumpSwapPool(acc.data);
  // Determine which side is the meme token vs WSOL
  const baseIsMint = parsed.baseMint.equals(mint);
  const quoteIsWsol =
    parsed.quoteMint.equals(WSOL_MINT) || parsed.baseMint.equals(WSOL_MINT);
  if (!quoteIsWsol) return null;

  const baseVault = await connection.getAccountInfo(
    parsed.poolBaseTokenAccount,
    "processed",
  );
  const quoteVault = await connection.getAccountInfo(
    parsed.poolQuoteTokenAccount,
    "processed",
  );
  if (!baseVault || !quoteVault) return null;

  const baseAmt = parseSplAmount(baseVault.data);
  const quoteAmt = parseSplAmount(quoteVault.data);

  // We quote as base = mint, quote = WSOL
  let quoteReserve: bigint;
  let baseReserve: bigint;
  if (parsed.quoteMint.equals(WSOL_MINT) && baseIsMint) {
    quoteReserve = quoteAmt;
    baseReserve = baseAmt;
  } else if (parsed.baseMint.equals(WSOL_MINT) && parsed.quoteMint.equals(mint)) {
    // inverted pool — treat carefully; skip inverted for v1
    return null;
  } else if (baseIsMint) {
    quoteReserve = quoteAmt;
    baseReserve = baseAmt;
  } else {
    return null;
  }

  return {
    venue: "pumpswap",
    address: poolAddress,
    mint,
    quoteMint: WSOL_MINT,
    quoteReserve,
    baseReserve,
    feeBps,
    extra: {
      parsed,
      feeRecipient: PUMP_FEE_RECIPIENTS_FALLBACK[0],
    },
  };
}

export function pickAmmFeeRecipient(): PublicKey {
  const i = Math.floor(Math.random() * PUMP_FEE_RECIPIENTS_FALLBACK.length);
  return PUMP_FEE_RECIPIENTS_FALLBACK[i]!;
}
