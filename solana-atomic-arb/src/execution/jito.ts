import bs58 from "bs58";
import type { VersionedTransaction } from "@solana/web3.js";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { JITO_ENGINES, JITO_TIP_ACCOUNTS } from "../constants.js";
import { config } from "../config.js";
import { log } from "../logger.js";

export function randomTipAccount(): PublicKey {
  return JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)]!;
}

export function buildJitoTipIx(
  from: PublicKey,
  lamports: bigint,
): TransactionInstruction {
  return SystemProgram.transfer({
    fromPubkey: from,
    toPubkey: randomTipAccount(),
    lamports: Number(lamports),
  });
}

export async function sendJitoBundle(
  tx: VersionedTransaction,
): Promise<string | null> {
  return sendJitoBundleMany([tx]);
}

export async function sendJitoBundleMany(
  txs: VersionedTransaction[],
): Promise<string | null> {
  const encoded = txs.map((t) => bs58.encode(t.serialize()));
  const engines = [
    config.jitoBlockEngine,
    ...JITO_ENGINES.filter((e) => e !== config.jitoBlockEngine),
  ];
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "sendBundle",
    params: [encoded],
  };
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.jitoUuid) headers["x-jito-auth"] = config.jitoUuid;

  for (const engine of engines) {
    try {
      const url = `${engine.replace(/\/$/, "")}/api/v1/bundles`;
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });
      const json = (await res.json()) as { result?: string; error?: unknown };
      if (json.result) {
        log.info("jito bundle accepted", {
          engine,
          id: json.result,
          n: txs.length,
        });
        return json.result;
      }
      log.warn("jito rejected", { engine, error: json.error });
    } catch (e) {
      log.debug("jito send failed", { engine, e: String(e) });
    }
  }
  return null;
}
