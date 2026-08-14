import {
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  type AccountInfo,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  BUY_DISC,
  PUMP_FEE_PROGRAM_ID,
  PUMP_FEE_RECIPIENTS_FALLBACK,
  PUMP_GLOBAL,
  PUMP_PROGRAM_ID,
  SELL_DISC,
  WSOL_MINT,
} from "../constants.js";
import type { PoolRef, Quote, TokenMeta } from "../types.js";
import {
  curveBuyTokensForSol,
  curveSellTokensForSol,
  curveSolForTokensOut,
  type BondingCurveState,
} from "../math/bonding-curve.js";
import { cpmmBuyBaseForQuote, cpmmSellBaseForQuote, priceImpactBps } from "../math/cpmm.js";
import { safeFeeBps } from "../math/fees.js";
import { ata, readPubkey, readU64, u64le } from "./common.js";

export function bondingCurvePda(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), mint.toBuffer()],
    PUMP_PROGRAM_ID,
  )[0];
}

export function bondingCurveV2Pda(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve-v2"), mint.toBuffer()],
    PUMP_PROGRAM_ID,
  )[0];
}

export function creatorVaultPda(creator: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("creator-vault"), creator.toBuffer()],
    PUMP_PROGRAM_ID,
  )[0];
}

export function eventAuthority(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("__event_authority")],
    PUMP_PROGRAM_ID,
  )[0];
}

export function globalVolumeAccumulator(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("global_volume_accumulator")],
    PUMP_PROGRAM_ID,
  )[0];
}

export function userVolumeAccumulator(user: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("user_volume_accumulator"), user.toBuffer()],
    PUMP_PROGRAM_ID,
  )[0];
}

export function feeConfigPda(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("fee_config"), PUMP_PROGRAM_ID.toBuffer()],
    PUMP_FEE_PROGRAM_ID,
  )[0];
}

export function parseBondingCurve(data: Buffer): BondingCurveState {
  return {
    virtualTokenReserves: readU64(data, 8),
    virtualSolReserves: readU64(data, 16),
    realTokenReserves: readU64(data, 24),
    realSolReserves: readU64(data, 32),
    tokenTotalSupply: readU64(data, 40),
    complete: data[48] === 1,
    creator: readPubkey(data, 49).toBase58(),
  };
}

/** Parse fee_recipient + rotating recipients out of the global account. */
export function parseGlobalFeeRecipients(data: Buffer): PublicKey[] {
  const found: PublicKey[] = [];
  const seen = new Set<string>();
  // fee_recipient sits at offset 8 + 1 + 32 = 41 on the classic layout
  const tryPush = (offset: number) => {
    if (offset + 32 > data.length) return;
    try {
      const k = new PublicKey(data.subarray(offset, offset + 32));
      const s = k.toBase58();
      if (seen.has(s)) return;
      // reject obviously invalid (all-zero / system)
      if (s === "11111111111111111111111111111111") return;
      seen.add(s);
      found.push(k);
    } catch {
      /* ignore */
    }
  };
  tryPush(41);
  // Scan the rest of the account for the well-known fallback set
  const fallback = new Set(PUMP_FEE_RECIPIENTS_FALLBACK.map((k) => k.toBase58()));
  for (let i = 8; i + 32 <= data.length; i++) {
    try {
      const s = new PublicKey(data.subarray(i, i + 32)).toBase58();
      if (fallback.has(s) && !seen.has(s)) {
        seen.add(s);
        found.push(new PublicKey(s));
      }
    } catch {
      /* ignore */
    }
  }
  return found.length ? found : PUMP_FEE_RECIPIENTS_FALLBACK;
}

export function poolFromCurve(
  mint: PublicKey,
  curve: BondingCurveState,
  curveAddress: PublicKey,
  feeBps: number,
): PoolRef | null {
  if (curve.complete || curve.realTokenReserves === 0n) return null;
  return {
    venue: "pumpfun",
    address: curveAddress,
    mint,
    quoteMint: WSOL_MINT,
    quoteReserve: curve.virtualSolReserves,
    baseReserve: curve.virtualTokenReserves,
    feeBps,
    extra: { curve, realToken: curve.realTokenReserves, realSol: curve.realSolReserves },
  };
}

export function quotePumpBuy(solIn: bigint, pool: PoolRef): Quote {
  const curve = pool.extra.curve as BondingCurveState | undefined;
  if (!curve) {
    // Dex-only screen: treat as CPMM on the reconstructed reserves.
    const fee = safeFeeBps(pool.feeBps);
    const r = cpmmBuyBaseForQuote(solIn, pool.quoteReserve, pool.baseReserve, fee);
    return {
      venue: "pumpfun",
      side: "buy",
      amountIn: solIn,
      amountOut: r.baseOut,
      venueFeeLamports: r.feePaid,
      priceImpactBps: priceImpactBps(solIn, pool.quoteReserve),
    };
  }
  const fee = safeFeeBps(pool.feeBps);
  const r = curveBuyTokensForSol(curve, solIn, fee);
  return {
    venue: "pumpfun",
    side: "buy",
    amountIn: solIn,
    amountOut: r.tokensOut,
    venueFeeLamports: r.feePaid,
    priceImpactBps: priceImpactBps(solIn, curve.virtualSolReserves),
  };
}

export function quotePumpSell(tokensIn: bigint, pool: PoolRef): Quote {
  const curve = pool.extra.curve as BondingCurveState | undefined;
  if (!curve) {
    const fee = safeFeeBps(pool.feeBps);
    const r = cpmmSellBaseForQuote(
      tokensIn,
      pool.quoteReserve,
      pool.baseReserve,
      fee,
    );
    return {
      venue: "pumpfun",
      side: "sell",
      amountIn: tokensIn,
      amountOut: r.quoteOut,
      venueFeeLamports: r.feePaid,
      priceImpactBps: priceImpactBps(tokensIn, pool.baseReserve),
    };
  }
  const fee = safeFeeBps(pool.feeBps);
  const r = curveSellTokensForSol(curve, tokensIn, fee);
  return {
    venue: "pumpfun",
    side: "sell",
    amountIn: tokensIn,
    amountOut: r.solOut,
    venueFeeLamports: r.feePaid,
    priceImpactBps: priceImpactBps(tokensIn, curve.virtualTokenReserves),
  };
}

export function exactSolForPumpBuy(tokensOut: bigint, pool: PoolRef): bigint {
  const curve = pool.extra.curve as BondingCurveState;
  return curveSolForTokensOut(curve, tokensOut, safeFeeBps(pool.feeBps)).solIn;
}

interface PumpIxArgs {
  user: PublicKey;
  mint: PublicKey;
  token: TokenMeta;
  curve: BondingCurveState;
  feeRecipient: PublicKey;
  includeV2: boolean;
}

function commonAccounts(a: PumpIxArgs) {
  const curve = bondingCurvePda(a.mint);
  const associatedCurve = getAssociatedTokenAddressSync(
    a.mint,
    curve,
    true,
    a.token.tokenProgram,
  );
  const userAta = ata(a.mint, a.user, a.token.tokenProgram);
  const creator = new PublicKey(a.curve.creator);
  const keys = [
    { pubkey: PUMP_GLOBAL, isSigner: false, isWritable: false },
    { pubkey: a.feeRecipient, isSigner: false, isWritable: true },
    { pubkey: a.mint, isSigner: false, isWritable: false },
    { pubkey: curve, isSigner: false, isWritable: true },
    { pubkey: associatedCurve, isSigner: false, isWritable: true },
    { pubkey: userAta, isSigner: false, isWritable: true },
    { pubkey: a.user, isSigner: true, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
  return { keys, userAta, creator };
}

export function buildPumpBuyIx(
  a: PumpIxArgs & { tokensOut: bigint; maxSolCost: bigint; trackVolume?: boolean },
): TransactionInstruction {
  const { keys, creator } = commonAccounts(a);
  // buy account order: ... system, token_program, creator_vault, event, program,
  // global_vol, user_vol, fee_config, fee_program [, bonding_curve_v2]
  keys.push(
    { pubkey: a.token.tokenProgram, isSigner: false, isWritable: false },
    { pubkey: creatorVaultPda(creator), isSigner: false, isWritable: true },
    { pubkey: eventAuthority(), isSigner: false, isWritable: false },
    { pubkey: PUMP_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: globalVolumeAccumulator(), isSigner: false, isWritable: false },
    { pubkey: userVolumeAccumulator(a.user), isSigner: false, isWritable: true },
    { pubkey: feeConfigPda(), isSigner: false, isWritable: false },
    { pubkey: PUMP_FEE_PROGRAM_ID, isSigner: false, isWritable: false },
  );
  if (a.includeV2) {
    keys.push({
      pubkey: bondingCurveV2Pda(a.mint),
      isSigner: false,
      isWritable: true,
    });
  }
  const track = a.trackVolume === false ? 0 : 1;
  const data = Buffer.concat([
    BUY_DISC,
    u64le(a.tokensOut),
    u64le(a.maxSolCost),
    Buffer.from([track]),
  ]);
  return new TransactionInstruction({ programId: PUMP_PROGRAM_ID, keys, data });
}

export function buildPumpSellIx(
  a: PumpIxArgs & { tokensIn: bigint; minSolOut: bigint },
): TransactionInstruction {
  const { keys, creator } = commonAccounts(a);
  // sell: ... system, creator_vault, token_program, event, program, fee_config, fee_program [, v2]
  keys.push(
    { pubkey: creatorVaultPda(creator), isSigner: false, isWritable: true },
    { pubkey: a.token.tokenProgram, isSigner: false, isWritable: false },
    { pubkey: eventAuthority(), isSigner: false, isWritable: false },
    { pubkey: PUMP_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: feeConfigPda(), isSigner: false, isWritable: false },
    { pubkey: PUMP_FEE_PROGRAM_ID, isSigner: false, isWritable: false },
  );
  if (a.includeV2) {
    keys.push({
      pubkey: bondingCurveV2Pda(a.mint),
      isSigner: false,
      isWritable: true,
    });
  }
  const data = Buffer.concat([SELL_DISC, u64le(a.tokensIn), u64le(a.minSolOut)]);
  return new TransactionInstruction({ programId: PUMP_PROGRAM_ID, keys, data });
}

export async function loadPumpPool(
  connection: Connection,
  mint: PublicKey,
  feeBps = 125,
): Promise<PoolRef | null> {
  const addr = bondingCurvePda(mint);
  const acc = await connection.getAccountInfo(addr, "processed");
  if (!acc) return null;
  return poolFromCurve(mint, parseBondingCurve(acc.data), addr, feeBps);
}

export function poolFromAccount(
  mint: PublicKey,
  acc: AccountInfo<Buffer>,
  feeBps = 125,
): PoolRef | null {
  if (!acc.owner.equals(PUMP_PROGRAM_ID)) return null;
  return poolFromCurve(mint, parseBondingCurve(acc.data), bondingCurvePda(mint), feeBps);
}

export { TOKEN_PROGRAM_ID };
