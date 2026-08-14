import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type TransactionInstruction,
} from "@solana/web3.js";
import type { SimResult } from "../types.js";
import { log } from "../logger.js";

export async function simulateArb(args: {
  connection: Connection;
  payer: PublicKey;
  ixs: TransactionInstruction[];
  luts?: AddressLookupTableAccount[];
}): Promise<SimResult> {
  const { blockhash } = await args.connection.getLatestBlockhash("processed");
  const msg = new TransactionMessage({
    payerKey: args.payer,
    recentBlockhash: blockhash,
    instructions: args.ixs,
  }).compileToV0Message(args.luts ?? []);
  const tx = new VersionedTransaction(msg);

  const pre = await args.connection.getBalance(args.payer, "processed");
  const sim = await args.connection.simulateTransaction(tx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "processed",
  });

  const logs = sim.value.logs ?? [];
  const units = sim.value.unitsConsumed ?? 0;
  if (sim.value.err) {
    const tail = logs
      .slice(-5)
      .map((l) => l.replace(/^Program log: /, "").slice(0, 90))
      .join(" || ");
    return {
      ok: false,
      logs,
      unitsConsumed: units,
      solDelta: 0n,
      err: `${JSON.stringify(sim.value.err)}${tail ? ` | ${tail}` : ""}`,
    };
  }

  // Best-effort SOL delta from post-balances if the RPC returns them.
  // simulateTransaction (legacy) does not always include account balances;
  // we treat a successful sim as "structurally valid" and rely on min_out
  // + profit-guard for the economic guarantee.
  let solDelta = 0n;
  const accounts = (
    sim.value as unknown as {
      accounts?: { lamports: number; owner: string }[] | null;
    }
  ).accounts;
  if (accounts && accounts[0]) {
    solDelta = BigInt(accounts[0].lamports) - BigInt(pre);
  }

  log.debug("simulation ok", { units, solDelta: solDelta.toString() });
  return { ok: true, logs, unitsConsumed: units, solDelta };
}

export function signVersioned(
  tx: VersionedTransaction,
  signer: Keypair,
): VersionedTransaction {
  tx.sign([signer]);
  return tx;
}

export async function compileTx(args: {
  connection: Connection;
  payer: PublicKey;
  ixs: TransactionInstruction[];
  luts?: AddressLookupTableAccount[];
}): Promise<VersionedTransaction> {
  const { blockhash } = await args.connection.getLatestBlockhash("confirmed");
  const tmpl = {
    payerKey: args.payer,
    recentBlockhash: blockhash,
    instructions: args.ixs,
  };
  // 1) v0 + ALTs  2) v0 no ALT  3) legacy (unsigned serialize)
  if (args.luts?.length) {
    try {
      return new VersionedTransaction(
        new TransactionMessage(tmpl).compileToV0Message(args.luts),
      );
    } catch (e) {
      log.debug("v0+ALT compile failed, trying without", String(e).slice(0, 80));
    }
  }
  try {
    return new VersionedTransaction(
      new TransactionMessage(tmpl).compileToV0Message([]),
    );
  } catch (e) {
    log.debug("v0 compile failed, trying legacy", String(e).slice(0, 80));
  }
  const legacy = new Transaction();
  legacy.feePayer = args.payer;
  legacy.recentBlockhash = blockhash;
  for (const ix of args.ixs) legacy.add(ix);
  const raw = legacy.serialize({
    requireAllSignatures: false,
    verifySignatures: false,
  });
  if (raw.length > 1232) {
    throw new Error(`legacy packet ${raw.length}b > 1232`);
  }
  return VersionedTransaction.deserialize(raw);
}

/** Packet size without calling unsigned tx.serialize() (that throws overruns). */
export function packetBytes(tx: VersionedTransaction): number {
  try {
    return tx.message.serialize().length + 1 + 64 * Math.max(1, tx.signatures.length);
  } catch {
    return 9_999;
  }
}
