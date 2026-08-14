/**
 * Sell leftover meme tokens (GTA6 dust etc.) and close ATAs so rent returns.
 *   npx tsx scripts/recover-dust.ts
 */
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createCloseAccountInstruction,
} from "@solana/spl-token";
import { config, assertConfig, sol } from "../src/config.js";
import { WSOL_MINT } from "../src/constants.js";
import { loadWallet } from "../src/wallet.js";
import { log } from "../src/logger.js";
import { ata, closeAtaIx, createAtaIx } from "../src/venues/common.js";
import { resolveTokenMeta, buildSdkLeg } from "../src/venues/sdk.js";
import { marketsForMint } from "../src/discovery/dexscreener.js";
import { slimToSwaps } from "../src/execution/compact.js";
import { bondingCurvePda } from "../src/venues/pumpfun.js";

async function main() {
  assertConfig();
  const wallet = loadWallet();
  const connection = new Connection(config.rpcUrl, "confirmed");
  const owner = wallet.publicKey;

  for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const accs = await connection.getParsedTokenAccountsByOwner(owner, {
      programId: program,
    });
    for (const { pubkey, account } of accs.value) {
      const info = account.data.parsed.info;
      const amount = BigInt(info.tokenAmount.amount);
      const mintStr = info.mint as string;
      if (mintStr === WSOL_MINT.toBase58()) {
        if (amount === 0n) {
          await sendClose(connection, wallet, pubkey, program);
        }
        continue;
      }
      if (amount === 0n) {
        await sendClose(connection, wallet, pubkey, program);
        continue;
      }
      log.info("leftover token — selling then closing", {
        mint: mintStr,
        amount: amount.toString(),
        ui: info.tokenAmount.uiAmountString,
      });
      try {
        await sellAndClose(connection, wallet, new PublicKey(mintStr), amount, program);
      } catch (e) {
        log.warn("recover failed", { mint: mintStr, e: String(e).slice(0, 220) });
      }
    }
  }
  const bal = await connection.getBalance(owner);
  log.info("wallet after recover", { sol: sol(BigInt(bal)) });
}

async function sellAndClose(
  connection: Connection,
  wallet: ReturnType<typeof loadWallet>,
  mint: PublicKey,
  amount: bigint,
  program: PublicKey,
) {
  const token = await resolveTokenMeta(connection, mint);
  const markets = await marketsForMint(mint.toBase58(), { requireMeteora: false });
  if (!markets) throw new Error("no markets");
  const venues = Object.keys(markets.venues) as (keyof typeof markets.venues)[];
  const prefer = ["pumpswap", "meteora-damm-v2", "meteora-dlmm", "pumpfun"] as const;
  let last = "";
  for (const v of prefer) {
    if (!venues.includes(v)) continue;
    const info = markets.venues[v];
    if (!info) continue;
    const address = v === "pumpfun" ? bondingCurvePda(mint) : info.pairAddress;
    const pool = {
      venue: v,
      address,
      mint,
      quoteMint: WSOL_MINT,
      quoteReserve: 1_000_000_000n,
      baseReserve: 1_000_000_000_000n,
      feeBps: 30,
      extra: {},
    };
    try {
      const sellIxs = slimToSwaps(
        await buildSdkLeg({
          connection,
          user: wallet.publicKey,
          token,
          pool,
          side: "sell",
          tokens: amount,
          solBound: 1n,
        }),
      );
      if (!sellIxs.length) continue;
      const ixs = [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
        createAtaIx(wallet.publicKey, wallet.publicKey, WSOL_MINT, TOKEN_PROGRAM_ID),
        ...sellIxs,
        closeAtaIx(ata(WSOL_MINT, wallet.publicKey, TOKEN_PROGRAM_ID), wallet.publicKey, wallet.publicKey),
        createCloseAccountInstruction(
          ata(mint, wallet.publicKey, program),
          wallet.publicKey,
          wallet.publicKey,
          [],
          program,
        ),
      ];
      const { blockhash } = await connection.getLatestBlockhash("confirmed");
      const msg = new TransactionMessage({
        payerKey: wallet.publicKey,
        recentBlockhash: blockhash,
        instructions: ixs,
      }).compileToV0Message([]);
      const tx = new VersionedTransaction(msg);
      tx.sign([wallet]);
      const sim = await connection.simulateTransaction(tx, { sigVerify: false });
      if (sim.value.err) {
        last = JSON.stringify(sim.value.err);
        log.debug("recover sim fail", { venue: v, err: last });
        continue;
      }
      const sig = await connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
      });
      await connection.confirmTransaction(sig, "confirmed");
      log.info("recovered", { mint: mint.toBase58(), venue: v, sig });
      return;
    } catch (e) {
      last = String(e).slice(0, 180);
    }
  }
  throw new Error(last || "no sell venue worked");
}

async function sendClose(
  connection: Connection,
  wallet: ReturnType<typeof loadWallet>,
  pubkey: PublicKey,
  program: PublicKey,
) {
  const ix = createCloseAccountInstruction(
    pubkey,
    wallet.publicKey,
    wallet.publicKey,
    [],
    program,
  );
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const { Transaction } = await import("@solana/web3.js");
  const tx = new Transaction({
    feePayer: wallet.publicKey,
    blockhash,
    lastValidBlockHeight,
  }).add(ix);
  tx.sign(wallet);
  const sig = await connection.sendRawTransaction(tx.serialize());
  await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight });
  log.info("closed empty ATA", { ata: pubkey.toBase58(), sig });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
