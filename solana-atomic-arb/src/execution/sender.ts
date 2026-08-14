import {
  Connection,
  Keypair,
  type VersionedTransaction,
} from "@solana/web3.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { sendJitoBundle } from "./jito.js";

export async function sendAtomic(args: {
  connection: Connection;
  tx: VersionedTransaction;
  signer: Keypair;
  useJito: boolean;
}): Promise<{ signature: string; via: "jito" | "rpc" } | null> {
  args.tx.sign([args.signer]);

  if (config.dryRun) {
    log.warn("DRY_RUN=true — transaction built and signed but NOT sent");
    return null;
  }

  if (args.useJito) {
    const id = await sendJitoBundle(args.tx);
    if (id) return { signature: id, via: "jito" };
    log.warn("jito failed, falling back to RPC");
  }

  const raw = args.tx.serialize();
  try {
    const sig = await args.connection.sendRawTransaction(raw, {
      skipPreflight: true,
      maxRetries: 2,
    });
    log.info("rpc sent", { sig });
    return { signature: sig, via: "rpc" };
  } catch (e) {
    log.error("rpc send failed", String(e));
    return null;
  }
}

export async function confirmSig(
  connection: Connection,
  signature: string,
): Promise<boolean> {
  try {
    const latest = await connection.getLatestBlockhash("confirmed");
    const res = await connection.confirmTransaction(
      {
        signature,
        blockhash: latest.blockhash,
        lastValidBlockHeight: latest.lastValidBlockHeight,
      },
      "confirmed",
    );
    return !res.value.err;
  } catch (e) {
    log.debug("confirm failed", String(e));
    return false;
  }
}
