import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
  getTransferFeeConfig,
  getTransferHook,
  unpackMint,
} from "@solana/spl-token";
import { WSOL_MINT } from "../constants.js";
import type { TokenMeta } from "../types.js";

export function u64le(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}

export function readU64(buf: Buffer, offset: number): bigint {
  return buf.readBigUInt64LE(offset);
}

export function readPubkey(buf: Buffer, offset: number): PublicKey {
  return new PublicKey(buf.subarray(offset, offset + 32));
}

export function ata(
  mint: PublicKey,
  owner: PublicKey,
  tokenProgram: PublicKey,
  allowOffCurve = false,
): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, allowOffCurve, tokenProgram);
}

export function detectTokenProgram(owner: PublicKey): PublicKey {
  if (owner.equals(TOKEN_2022_PROGRAM_ID)) return TOKEN_2022_PROGRAM_ID;
  return TOKEN_PROGRAM_ID;
}

export function wrapSolIxs(
  owner: PublicKey,
  lamports: bigint,
  wsolAta: PublicKey,
  createAta: boolean,
): TransactionInstruction[] {
  const ixs: TransactionInstruction[] = [];
  if (createAta) {
    ixs.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        wsolAta,
        owner,
        WSOL_MINT,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ),
    );
  }
  if (lamports > 0n) {
    ixs.push(
      SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: wsolAta,
        lamports: Number(lamports),
      }),
    );
    ixs.push(createSyncNativeInstruction(wsolAta));
  }
  return ixs;
}

export function closeAtaIx(
  account: PublicKey,
  dest: PublicKey,
  owner: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  return createCloseAccountInstruction(account, dest, owner, [], tokenProgram);
}

export function createAtaIx(
  payer: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey,
): TransactionInstruction {
  const dest = ata(mint, owner, tokenProgram);
  return createAssociatedTokenAccountIdempotentInstruction(
    payer,
    dest,
    owner,
    mint,
    tokenProgram,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
}

export function parseSplAmount(data: Buffer): bigint {
  // SPL token account: amount at offset 64
  if (data.length < 72) return 0n;
  return data.readBigUInt64LE(64);
}

export function tokenMetaFromMintAccount(
  mint: PublicKey,
  acc: { owner: PublicKey; data: Buffer },
): TokenMeta {
  const tokenProgram = detectTokenProgram(acc.owner);
  let decimals = acc.data.length > 44 ? acc.data[44]! : 6;
  let hasTransferFee = false;
  let hasTransferHook = false;
  try {
    const unpacked = unpackMint(
      mint,
      {
        executable: false,
        lamports: 0,
        owner: acc.owner,
        data: acc.data,
      },
      tokenProgram,
    );
    decimals = unpacked.decimals;
    if (tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
      try {
        const fee = getTransferFeeConfig(unpacked);
        hasTransferFee = Boolean(
          fee &&
            (fee.newerTransferFee.transferFeeBasisPoints > 0 ||
              fee.olderTransferFee.transferFeeBasisPoints > 0),
        );
      } catch {
        /* metadata-only Token-2022 — App, etc. */
      }
      try {
        hasTransferHook = Boolean(getTransferHook(unpacked));
      } catch {
        /* no hook extension */
      }
    }
  } catch {
    /* keep raw decimals; do NOT treat "data > 82" as a transfer fee —
       Token-2022 + metadataPointer is larger than 82 with 0 fee. */
  }
  return { mint, decimals, tokenProgram, hasTransferFee, hasTransferHook };
}
