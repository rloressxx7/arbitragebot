import {
  AddressLookupTableAccount,
  Connection,
  PublicKey,
  type TransactionInstruction,
} from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  METEORA_DAMM_V1_PROGRAM_ID,
  METEORA_DAMM_V2_PROGRAM_ID,
  METEORA_DLMM_PROGRAM_ID,
  PUMP_AMM_PROGRAM_ID,
  PUMP_PROGRAM_ID,
} from "../constants.js";
import { log } from "../logger.js";

const SWAP_PROGRAMS = new Set([
  PUMP_PROGRAM_ID.toBase58(),
  PUMP_AMM_PROGRAM_ID.toBase58(),
  // PUMP_FEE_PROGRAM_ID is a CPI target — a leftover top-level fee ix
  // is IncorrectProgramId. Keep only the venue swap program.
  METEORA_DLMM_PROGRAM_ID.toBase58(),
  METEORA_DAMM_V2_PROGRAM_ID.toBase58(),
  METEORA_DAMM_V1_PROGRAM_ID.toBase58(),
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  "routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS",
]);

export function ixTrace(ixs: TransactionInstruction[]): string[] {
  return ixs.map((ix, i) => {
    const id = ix.programId.toBase58();
    const short =
      id === "ComputeBudget111111111111111111111111111111"
        ? "cu"
        : id === "11111111111111111111111111111111"
          ? "system"
          : id === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()
            ? "ata"
            : id === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
              ? "spl"
              : id === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
                ? "t22"
                : id.slice(0, 6);
    return `${i}:${short}`;
  });
}

const ATA = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
const COMPUTE = "ComputeBudget111111111111111111111111111111";
const SYSTEM = "11111111111111111111111111111111";

/** Keep only venue swap ixs — drop wrap/ATA/close/compute the SDKs prepend. */
export function slimToSwaps(ixs: TransactionInstruction[]): TransactionInstruction[] {
  return ixs.filter((ix) => SWAP_PROGRAMS.has(ix.programId.toBase58()));
}

export function countAccounts(ixs: TransactionInstruction[]): number {
  const s = new Set<string>();
  for (const ix of ixs) {
    s.add(ix.programId.toBase58());
    for (const k of ix.keys) s.add(k.pubkey.toBase58());
  }
  return s.size;
}

export function dropHousekeeping(ixs: TransactionInstruction[]): TransactionInstruction[] {
  return ixs.filter((ix) => {
    const id = ix.programId.toBase58();
    if (id === COMPUTE || id === ATA || id === SYSTEM) return false;
    // Token close (9) / sync native (17) — we do those once ourselves.
    if (ix.data.length >= 1 && (ix.data[0] === 9 || ix.data[0] === 17)) return false;
    return true;
  });
}

/** K-HOME reference ALTs + a few well-known Jupiter/Meteora tables. */
const KNOWN_ALTS = [
  "6YpHhDtrd6UqTVo65HxGhzUC8MTmz9Z6opqDcnZUkpL",
  "GtS5D7BauX4fRCSr6xR8MpjKgTNGidDjfU5B1g1NfNGw",
  "D1cWt4mQbCUav3DwjDbvbFNX6dZ2Uf5T5xFNJjCSaC4y",
  "2immgwYNHBbyVQKVGCEkgWpi53bLwWNRMB5G2nbgYV17",
];

const altCache = new Map<string, AddressLookupTableAccount | null>();

export async function loadLookupTables(
  connection: Connection,
): Promise<AddressLookupTableAccount[]> {
  const out: AddressLookupTableAccount[] = [];
  for (const id of KNOWN_ALTS) {
    if (altCache.has(id)) {
      const hit = altCache.get(id);
      if (hit) out.push(hit);
      continue;
    }
    try {
      const pk = new PublicKey(id);
      const res = await connection.getAddressLookupTable(pk);
      const acc = res.value;
      altCache.set(id, acc);
      if (acc) out.push(acc);
    } catch {
      altCache.set(id, null);
    }
  }
  if (out.length) {
    log.info("loaded ALTs", { n: out.length, keys: out.reduce((a, t) => a + t.state.addresses.length, 0) });
  }
  return out;
}
