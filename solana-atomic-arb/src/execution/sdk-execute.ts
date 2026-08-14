/**
 * Primary execution path: official SDKs compose buy + sell into ONE
 * VersionedTransaction. Simulate first. Send only if NET > MIN_PROFIT
 * and the simulation succeeds. Fees stay at the floor (CU tightened
 * from the sim, Jito only when the remaining edge can afford it).
 */
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  type TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { config, sol } from "../config.js";
import { ATA_RENT_LAMPORTS, WSOL_MINT } from "../constants.js";
import { log } from "../logger.js";
import type { ArbOpportunity, PoolRef, TokenMeta } from "../types.js";
import { ata, closeAtaIx, createAtaIx } from "../venues/common.js";
import { buildSdkLeg, resolveTokenMeta } from "../venues/sdk.js";
import {
  lastLiveQuoteError,
  quoteLiveFixed,
  quoteLiveSized,
} from "../venues/live-quote.js";
import { buildProfitGuardIx } from "./profit-guard.js";
import { buildJitoTipIx } from "./jito.js";
import { compileTx, packetBytes, simulateArb } from "./simulate.js";
import { countAccounts, ixTrace, loadLookupTables, slimToSwaps } from "./compact.js";
import { wrapSolIxs } from "../venues/common.js";
import { confirmSig, sendAtomic } from "./sender.js";
import { fetchSettlement, logSettlement } from "./settlement.js";
import { walletGateLive } from "./safety.js";
import { pickCuPrice } from "../math/fees.js";
import { dlmmExecBlocked, usesDlmm } from "./rank.js";

export interface SdkExecResult {
  ok: boolean;
  signature?: string;
  reason?: string;
  realizedNet?: bigint;
}

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

function stripComputeBudget(ixs: TransactionInstruction[]): TransactionInstruction[] {
  return ixs.filter((ix) => ix.programId.toBase58() !== COMPUTE_BUDGET);
}

function hasCloseOf(ixs: TransactionInstruction[], account: PublicKey): boolean {
  const target = account.toBase58();
  return ixs.some((ix) => {
    if (ix.data.length < 1 || ix.data[0] !== 9) return false; // CloseAccount
    return ix.keys.some((k) => k.pubkey.toBase58() === target);
  });
}

export async function executeSdkAtomic(args: {
  connection: Connection;
  sendConn: Connection;
  signer: Keypair;
  token: TokenMeta;
  opp: ArbOpportunity;
  walletLamports: bigint;
  pools?: PoolRef[];
}): Promise<SdkExecResult> {
  const { connection, signer, walletLamports } = args;
  let opp = args.opp;
  const user = signer.publicKey;

  // Mint owner IS the token program. Guessing TOKEN_PROGRAM_ID on a
  // Token-2022 mint (App = TokenzQd…) → ATA ix 2 = IncorrectProgramId.
  let token = args.token;
  try {
    token = await resolveTokenMeta(connection, args.token.mint, args.token.symbol);
  } catch (e) {
    return { ok: false, reason: `mint unreadable: ${String(e).slice(0, 140)}` };
  }
  if (token.hasTransferHook) {
    return { ok: false, reason: "transfer-hook mint — extra accounts, skip" };
  }
  log.info("token program", {
    symbol: token.symbol ?? args.opp.symbol,
    program: token.tokenProgram.toBase58().startsWith("Tokenz")
      ? "token-2022"
      : "spl",
    decimals: token.decimals,
    transferFee: token.hasTransferFee,
  });

  const gate0 = await walletGateLive({
    connection,
    wallet: user,
    mint: token.mint,
    tokenProgram: token.tokenProgram,
    walletLamports,
    solIn: opp.solIn,
  });
  if (!gate0.ok) return { ok: false, reason: gate0.reason };

  const listed = args.pools ?? [opp.buy, opp.sell];
  const onlyDlmm =
    (listed.length > 0 && listed.every((p) => p.venue === "meteora-dlmm")) ||
    (listed.length < 2 && usesDlmm(opp));
  if (dlmmExecBlocked() && onlyDlmm) {
    return {
      ok: false,
      reason:
        "dlmm-needs-helius: RPC 403/blocked on getMultiple (429 is NOT this). " +
        "RPC_URL must be Helius/Triton — do NOT cp .env.example over .env.",
    };
  }

  const py = !!opp.fromStream;
  const live = py
    ? await quoteLiveFixed(connection, opp.buy, opp.sell, opp.solIn, token)
    : await quoteLiveSized(connection, listed, opp.solIn, token);
  if (!live) {
    return {
      ok: false,
      reason: `sdk quote failed: ${lastLiveQuoteError()}`,
    };
  }
  if (!py) {
    opp = { ...opp, buy: live.buy, sell: live.sell, solIn: live.solIn };
  } else {
    opp = { ...opp, solIn: live.solIn };
  }
  const liveNet = live.net;
  if (!py && liveNet <= 0n) {
    return {
      ok: false,
      reason: `no live-green size (best ${sol(live.solIn)} NET ${sol(liveNet)})`,
    };
  }
  let buyFloor = live.buyMinOut > 0n ? live.buyMinOut : live.tokens;
  opp.tokens = buyFloor;
  opp.solOut = live.solOut;
  opp.minTokenOut = buyFloor;
  if (py) {
    opp.minSolOut = live.minSolOut > 1n ? live.minSolOut : 1n;
  } else {
    const floor = opp.solIn + 1n;
    let minOutLock = live.minSolOut > floor ? live.minSolOut : floor;
    if (minOutLock > live.solOut) minOutLock = floor;
    opp.minSolOut = minOutLock;
  }
  opp.netProfit = liveNet;

  log.info(py ? "py-signal" : "SDK compose (no jupiter gate)", {
    symbol: args.opp.symbol,
    route: `${opp.buy.venue}→${opp.sell.venue}`,
    buyPool: opp.buy.address.toBase58(),
    sellPool: opp.sell.address.toBase58(),
    in: sol(opp.solIn),
    tokens: live.tokens.toString(),
    sellAll: true,
    net: sol(opp.netProfit),
  });

  // Buy is exact-in of solIn. Wrap covers official maxQuote (PumpSwap fees).
  let maxQuote = live.maxSolIn > opp.solIn ? live.maxSolIn : opp.solIn;
  const wrapCap =
    walletLamports > opp.solIn + 2_000_000n
      ? walletLamports - 2_000_000n
      : opp.solIn;
  if (maxQuote > wrapCap) maxQuote = wrapCap;
  if (maxQuote < opp.solIn) maxQuote = opp.solIn;
  const minSolOut = opp.minSolOut!;
  const buySolIn = opp.solIn;

  const wsolAta = ata(WSOL_MINT, user, TOKEN_PROGRAM_ID);
  const luts = await loadLookupTables(connection);

  const draftCu = 350_000;
  const draftPrice = pickCuPrice();

  const compose = async (
    cuLimit: number,
    cuPrice: number,
  ): Promise<TransactionInstruction[]> => {
    const ixs: TransactionInstruction[] = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }),
    ];
    ixs.push(createAtaIx(user, user, token.mint, token.tokenProgram));
    // One wrap for the buy. SDKs also wrap/close — we strip those below
    // so the packet fits (POWERS failed with "encoding overruns").
    ixs.push(...wrapSolIxs(user, maxQuote, wsolAta, true));

    const buyIxs = slimToSwaps(
      await buildSdkLeg({
        connection,
        user,
        token,
        pool: opp.buy,
        side: "buy",
        tokens: buyFloor,
        // Exact-in: spend solIn. PumpSwap buyQuoteInput + DAMM amountIn.
        solBound: buySolIn,
      }),
    );
    const sellIxs = slimToSwaps(
      await buildSdkLeg({
        connection,
        user,
        token,
        pool: opp.sell,
        side: "sell",
        tokens: buyFloor,
        solBound: minSolOut,
      }),
    );
    if (!buyIxs.length) throw new Error(`no swap ix from ${opp.buy.venue} buy`);
    if (!sellIxs.length) throw new Error(`no swap ix from ${opp.sell.venue} sell`);
    ixs.push(...buyIxs, ...sellIxs);
    ixs.push(closeAtaIx(wsolAta, user, user, TOKEN_PROGRAM_ID));
    // Close token ATA so rent (~0.002) returns. Fails (and we skip) if sell left dust.
    ixs.push(closeAtaIx(ata(token.mint, user, token.tokenProgram), user, user, token.tokenProgram));

    if (config.profitGuardProgramId && !py) {
      const network =
        5_000n +
        (BigInt(cuLimit) * BigInt(cuPrice)) / 1_000_000n +
        opp.jitoTip;
      const floor = walletLamports - network + config.minProfitLamports;
      ixs.push(
        buildProfitGuardIx(
          config.profitGuardProgramId,
          user,
          floor > 0n ? floor : 0n,
          0,
        ),
      );
    }
    if (config.jitoEnabled && opp.jitoTip > 0n) {
      ixs.push(buildJitoTipIx(user, opp.jitoTip));
    }
    return ixs;
  };

  let ixs: TransactionInstruction[];
  try {
    ixs = await compose(draftCu, draftPrice);
  } catch (e) {
    const msg = String(e);
    if (/403|Request blocked|-32602/i.test(msg) && !/429|Too Many/i.test(msg)) {
      const { markRpcBlocked } = await import("../rpc.js");
      markRpcBlocked("sdk build");
    }
    return { ok: false, reason: `sdk build failed: ${msg.slice(0, 220)}` };
  }

  const nAcc = countAccounts(ixs);
  log.info("sdk packet", {
    ixs: ixs.length,
    accounts: nAcc,
    alts: luts.length,
    trace: ixTrace(ixs),
    tokenProgram: token.tokenProgram.toBase58().startsWith("Tokenz")
      ? "token-2022"
      : "spl",
  });

  let compiled: Awaited<ReturnType<typeof compileTx>>;
  try {
    compiled = await compileTx({ connection, payer: user, ixs, luts });
    const bytes = packetBytes(compiled);
    log.info("compiled", { bytes, accounts: nAcc });
    if (bytes > 1232) {
      return { ok: false, reason: `tx too large (${bytes}b / ${nAcc} acc)` };
    }
  } catch (e) {
    return {
      ok: false,
      reason: `compile failed: ${String(e).slice(0, 180)} (acc=${nAcc} alts=${luts.length})`,
    };
  }

  let sim = await simulateArb({ connection, payer: user, ixs, luts });
  if (!sim.ok && py) {
    // Sell-all still happened; leftover dust can block token-ATA close. Drop close, send.
    try {
      const stripped = ixs.filter((ix) => {
        if (ix.data.length < 1 || ix.data[0] !== 9) return true;
        const tokenAta = ata(token.mint, user, token.tokenProgram).toBase58();
        return !ix.keys.some((k) => k.pubkey.toBase58() === tokenAta);
      });
      if (stripped.length !== ixs.length) {
        const retry = await simulateArb({ connection, payer: user, ixs: stripped, luts });
        if (retry.ok) {
          ixs = stripped;
          sim = retry;
        }
      }
    } catch {
      /* keep first sim */
    }
  }
  if (!sim.ok && /6002|0x1772|insufficient funds|0x1/i.test(sim.err ?? "")) {
    buyFloor = (buyFloor * 8n) / 10n;
    if (buyFloor < 1n) buyFloor = 1n;
    opp.tokens = buyFloor;
    try {
      ixs = await compose(draftCu, draftPrice);
      sim = await simulateArb({ connection, payer: user, ixs, luts });
    } catch {
      /* keep fail */
    }
  }
  if (!sim.ok) {
    return {
      ok: false,
      reason: `sim fail: ${sim.err ?? "unknown"} [${ixTrace(ixs).join(" ")}]`,
    };
  }

  // Tighten CU from the real simulation so priority fee stays tiny.
  const tightCu = Math.min(
    1_400_000,
    Math.max(80_000, Math.ceil(sim.unitsConsumed * config.cuMargin)),
  );
  const tightPrice = pickCuPrice();
  if (tightCu !== draftCu || tightPrice !== draftPrice) {
    try {
      ixs = await compose(tightCu, tightPrice);
    } catch {
      /* keep the simulated draft */
    }
  }

  if (!py) {
    const realPriority = (BigInt(tightCu) * BigInt(tightPrice)) / 1_000_000n;
    const netAfter = opp.netProfit - realPriority;
    if (netAfter <= 0n) {
      return {
        ok: false,
        reason: `NET after real priority ${sol(netAfter)} <= 0`,
      };
    }
  }

  const tx = await compileTx({
    connection: args.sendConn,
    payer: user,
    ixs,
    luts,
  });
  const sent = await sendAtomic({
    connection: args.sendConn,
    tx,
    signer,
    useJito: false, // tips eat the edge; RPC send is enough at min fees
  });
  if (!sent) {
    return { ok: false, reason: config.dryRun ? "DRY_RUN" : "send failed" };
  }

  const landed = await confirmSig(args.sendConn, sent.signature);
  if (!landed) {
    return { ok: false, signature: sent.signature, reason: "not confirmed" };
  }

  const settle = await fetchSettlement(
    args.sendConn,
    sent.signature,
    user,
    token.mint,
    token.decimals,
  );
  if (settle) logSettlement(settle, token.decimals);

  return {
    ok: true,
    signature: sent.signature,
    realizedNet: settle?.realizedNet,
  };
}

export { ATA_RENT_LAMPORTS };
