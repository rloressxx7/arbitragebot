/**
 * Recover rent from leftover WSOL / empty token ATAs after dust-y runs.
 * Usage: npx tsx scripts/close-atas.ts [mint ...]
 */
import {
  Connection,
  PublicKey,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createCloseAccountInstruction,
} from "@solana/spl-token";
import { config, assertConfig } from "../src/config.js";
import { loadWallet } from "../src/wallet.js";
import { log } from "../src/logger.js";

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
      const mint = info.mint as string;
      const isWsol =
        mint === "So11111111111111111111111111111111111111112";
      if (amount !== 0n && !isWsol) {
        log.info("skip non-empty", { mint, amount: amount.toString() });
        continue;
      }
      const ix = createCloseAccountInstruction(pubkey, owner, owner, [], program);
      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash();
      const { Transaction } = await import("@solana/web3.js");
      const tx = new Transaction({
        feePayer: owner,
        blockhash,
        lastValidBlockHeight,
      }).add(ix);
      tx.sign(wallet);
      const sig = await connection.sendRawTransaction(tx.serialize());
      await connection.confirmTransaction({
        signature: sig,
        blockhash,
        lastValidBlockHeight,
      });
      log.info("closed ATA", { mint, ata: pubkey.toBase58(), sig });
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
