import {
  PublicKey,
  TransactionInstruction,
  type AccountMeta,
} from "@solana/web3.js";
import { u64le } from "../venues/common.js";

/**
 * Optional on-chain assertion you deploy from programs/profit-guard.
 *
 * Instruction data:
 *   [0]      mode   0 = check lamports, 1 = check SPL token amount
 *   [1..9]   min    u64 LE
 *
 * Accounts:
 *   [0]  the account whose balance is asserted (wallet or token ATA)
 *
 * If the balance is below `min` the whole atomic transaction reverts —
 * buy + sell + wrap all unwind. You lose only the priority fee.
 */
export function buildProfitGuardIx(
  programId: PublicKey,
  account: PublicKey,
  min: bigint,
  mode: 0 | 1 = 0,
): TransactionInstruction {
  const keys: AccountMeta[] = [
    { pubkey: account, isSigner: false, isWritable: false },
  ];
  const data = Buffer.concat([Buffer.from([mode]), u64le(min)]);
  return new TransactionInstruction({ programId, keys, data });
}
