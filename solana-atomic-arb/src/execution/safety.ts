import { Connection, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ATA_RENT_LAMPORTS, WSOL_MINT } from "../constants.js";
import { config, sol } from "../config.js";
import { getMultiple } from "../rpc.js";
import { ata } from "../venues/common.js";

/** Peak SOL locked while a PumpSwap/Meteora arb tx is in flight (2 ATAs). */
export const ATA_PEAK_LAMPORTS = ATA_RENT_LAMPORTS * 2n;
export const FEE_PAD_LAMPORTS = 120_000n; // sig + priority + rounding

export interface WalletGate {
  ok: boolean;
  reason?: string;
  maxTrade: bigint;
  need: bigint;
}

/**
 * A PumpSwap ↔ Meteora (or any WSOL) arb must create:
 *   - WSOL ATA  (~0.002039 SOL rent)
 *   - token ATA (~0.002039 SOL rent)
 * then wrap `solIn`. Those rents return if the same tx closes the ATAs,
 * but they must be available UP FRONT. The failed CHEEMS buy died here:
 * wrap 0.003 + first ATA left < 0.002 for the second ATA.
 */
export function walletGate(walletLamports: bigint, solIn: bigint): WalletGate {
  const need = solIn + ATA_PEAK_LAMPORTS + FEE_PAD_LAMPORTS;
  const maxTrade =
    walletLamports > ATA_PEAK_LAMPORTS + FEE_PAD_LAMPORTS
      ? walletLamports - ATA_PEAK_LAMPORTS - FEE_PAD_LAMPORTS
      : 0n;

  if (walletLamports < ATA_PEAK_LAMPORTS + FEE_PAD_LAMPORTS + 200_000n) {
    return {
      ok: false,
      maxTrade,
      need,
      reason:
        `wallet ${sol(walletLamports)} SOL cannot cover 2 ATA rents ` +
        `(${sol(ATA_PEAK_LAMPORTS)}) + fees. Deposit at least 0.02 SOL ` +
        `(0.05+ recommended). A failed buy still costs the tx fee; ` +
        `a successful buy-only leaves you holding the token.`,
    };
  }
  if (solIn < 150_000n) {
    return {
      ok: false,
      maxTrade,
      need,
      reason: `trade ${sol(solIn)} SOL is dust — fees will exceed any edge`,
    };
  }
  if (walletLamports < need) {
    return {
      ok: false,
      maxTrade,
      need,
      reason:
        `need ${sol(need)} SOL in the wallet for this size ` +
        `(trade ${sol(solIn)} + 2 ATA rents + fees), have ${sol(walletLamports)}. ` +
        `Max safe size right now: ${sol(maxTrade)} SOL`,
    };
  }
  if (maxTrade > 0n && solIn > maxTrade) {
    return {
      ok: false,
      maxTrade,
      need,
      reason: `solIn ${sol(solIn)} > max safe ${sol(maxTrade)}`,
    };
  }
  return { ok: true, maxTrade, need };
}

/** Count only ATAs that do not exist yet — leftover GTA6 ATA must not block the next trade. */
export async function walletGateLive(args: {
  connection: Connection;
  wallet: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
  walletLamports: bigint;
  solIn: bigint;
}): Promise<WalletGate> {
  const tokenAta = ata(args.mint, args.wallet, args.tokenProgram);
  const wsolAta = ata(WSOL_MINT, args.wallet, TOKEN_PROGRAM_ID);
  let missing = 0n;
  try {
    const accs = await getMultiple(args.connection, [tokenAta, wsolAta], "processed");
    if (!accs[0]) missing += ATA_RENT_LAMPORTS;
    if (!accs[1]) missing += ATA_RENT_LAMPORTS;
  } catch {
    missing = ATA_PEAK_LAMPORTS;
  }
  const need = args.solIn + missing + FEE_PAD_LAMPORTS;
  const maxTrade =
    args.walletLamports > missing + FEE_PAD_LAMPORTS
      ? args.walletLamports - missing - FEE_PAD_LAMPORTS
      : 0n;
  if (args.walletLamports < missing + FEE_PAD_LAMPORTS + 80_000n) {
    return {
      ok: false,
      maxTrade,
      need,
      reason:
        `wallet ${sol(args.walletLamports)} SOL cannot cover missing ATA rent ` +
        `(${sol(missing)}) + fees. Close leftover ATAs: npm run recover`,
    };
  }
  if (args.solIn < 150_000n) {
    return {
      ok: false,
      maxTrade,
      need,
      reason: `trade ${sol(args.solIn)} SOL is dust — fees will exceed any edge`,
    };
  }
  if (args.walletLamports < need) {
    return {
      ok: false,
      maxTrade,
      need,
      reason:
        `need ${sol(need)} (trade ${sol(args.solIn)} + ${sol(missing)} new ATA + fees), ` +
        `have ${sol(args.walletLamports)}. Max safe ${sol(maxTrade)}`,
    };
  }
  return { ok: true, maxTrade, need };
}

/** True when even a generous 2% edge on max-safe size cannot beat min profit + fees. */
export function executionPointless(walletLamports: bigint): boolean {
  const g = walletGate(walletLamports, 200_000n);
  if (!g.ok && g.maxTrade < 200_000n) return true;
  const optimistic = (g.maxTrade * 200n) / 10_000n; // 2%
  return optimistic < config.minProfitLamports + FEE_PAD_LAMPORTS;
}
