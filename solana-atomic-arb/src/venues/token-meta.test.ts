import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  detectTokenProgram,
  tokenMetaFromMintAccount,
} from "./common.js";
import { ixTrace } from "../execution/compact.js";
import { ComputeBudgetProgram, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";

const MINT = new PublicKey("49nkLrXi8nCZBVKsShDNasEtPe4Vn1mx9Xbr3kTa8pTL");

test("detectTokenProgram distinguishes Token-2022 from classic SPL", () => {
  assert.ok(detectTokenProgram(TOKEN_2022_PROGRAM_ID).equals(TOKEN_2022_PROGRAM_ID));
  assert.ok(detectTokenProgram(TOKEN_PROGRAM_ID).equals(TOKEN_PROGRAM_ID));
  assert.ok(detectTokenProgram(SystemProgram.programId).equals(TOKEN_PROGRAM_ID));
});

test("classic 82-byte mint is SPL with no transfer fee", () => {
  const data = Buffer.alloc(82);
  data[44] = 6;
  const meta = tokenMetaFromMintAccount(MINT, { owner: TOKEN_PROGRAM_ID, data });
  assert.ok(meta.tokenProgram.equals(TOKEN_PROGRAM_ID));
  assert.equal(meta.decimals, 6);
  assert.equal(meta.hasTransferFee, false);
  assert.equal(meta.hasTransferHook, false);
});

test("Token-2022 + oversized data is NOT assumed to be a transfer-fee mint", () => {
  // App (49nkLr…) is Token-2022 + metadataPointer, no transfer fee.
  // Old heuristic (data.length > 82) would skip it and never trade.
  const data = Buffer.alloc(165);
  data[44] = 6;
  const meta = tokenMetaFromMintAccount(MINT, {
    owner: TOKEN_2022_PROGRAM_ID,
    data,
  });
  assert.ok(meta.tokenProgram.equals(TOKEN_2022_PROGRAM_ID));
  assert.equal(meta.hasTransferFee, false);
  assert.equal(meta.hasTransferHook, false);
});

test("ixTrace labels ATA / token-2022 / compute budget", () => {
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
    new TransactionInstruction({
      programId: ASSOCIATED_TOKEN_PROGRAM_ID,
      keys: [],
      data: Buffer.from([1]),
    }),
    new TransactionInstruction({
      programId: TOKEN_2022_PROGRAM_ID,
      keys: [],
      data: Buffer.from([17]),
    }),
  ];
  assert.deepEqual(ixTrace(ixs), ["0:cu", "1:cu", "2:ata", "3:t22"]);
});
