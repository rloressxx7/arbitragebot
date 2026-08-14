import {
  ComputeBudgetProgram,
  type Connection,
  type PublicKey,
  type TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount } from "@solana/spl-token";
import { config } from "../config.js";
import { applySlippageDown } from "../math/cpmm.js";
import { applyBpsUp } from "../math/bn.js";
import type { ArbOpportunity, BuiltArb, TokenMeta } from "../types.js";
import { ata, closeAtaIx, createAtaIx, wrapSolIxs } from "../venues/common.js";
import {
  buildPumpBuyIx,
  buildPumpSellIx,
  exactSolForPumpBuy,
} from "../venues/pumpfun.js";
import {
  buildPumpSwapBuyIx,
  buildPumpSwapSellIx,
  pickAmmFeeRecipient,
  type PumpSwapPoolData,
} from "../venues/pumpswap.js";
import { buildMeteoraSwapIxs } from "../venues/meteora.js";
import { buildProfitGuardIx } from "./profit-guard.js";
import { buildJitoTipIx } from "./jito.js";
import { WSOL_MINT } from "../constants.js";
import type { BondingCurveState as BCS } from "../math/bonding-curve.js";

export async function buildAtomicTx(args: {
  connection: Connection;
  user: PublicKey;
  token: TokenMeta;
  opp: ArbOpportunity;
  walletLamports: bigint;
  pumpFeeRecipient: PublicKey;
  includePumpV2: boolean;
  cuLimit: number;
  cuPrice: number;
}): Promise<BuiltArb> {
  const { connection, user, token, opp } = args;
  const ixs: TransactionInstruction[] = [];

  ixs.push(
    ComputeBudgetProgram.setComputeUnitLimit({ units: args.cuLimit }),
    ComputeBudgetProgram.setComputeUnitPrice({
      microLamports: args.cuPrice,
    }),
  );

  const userTokenAta = ata(token.mint, user, token.tokenProgram);
  const userWsolAta = ata(WSOL_MINT, user, TOKEN_PROGRAM_ID);

  let tokenAtaExists = false;
  let tokenAtaBalance = 0n;
  try {
    const acc = await getAccount(
      connection,
      userTokenAta,
      "processed",
      token.tokenProgram,
    );
    tokenAtaExists = true;
    tokenAtaBalance = acc.amount;
  } catch {
    tokenAtaExists = false;
  }

  let wsolExists = false;
  try {
    await getAccount(connection, userWsolAta, "processed", TOKEN_PROGRAM_ID);
    wsolExists = true;
  } catch {
    wsolExists = false;
  }

  const createdTokenAta = !tokenAtaExists;
  const needsWsol =
    opp.buy.venue !== "pumpfun" || opp.sell.venue !== "pumpfun";
  const createdWsolAta = needsWsol && !wsolExists;

  if (createdTokenAta) {
    ixs.push(createAtaIx(user, user, token.mint, token.tokenProgram));
  }

  // How much WSOL do we need to wrap?
  // Pump.fun buy spends native SOL. PumpSwap / Meteora buy spend WSOL.
  const wrapLamports =
    opp.buy.venue === "pumpfun"
      ? 0n
      : applyBpsUp(opp.solIn, BigInt(config.slippageBps) + 5n);

  if (needsWsol) {
    ixs.push(
      ...wrapSolIxs(user, wrapLamports, userWsolAta, createdWsolAta),
    );
  }

  // ---- BUY LEG ----------------------------------------------------------
  ixs.push(
    ...(await buildLeg({
      connection,
      user,
      token,
      opp,
      side: "buy",
      pumpFeeRecipient: args.pumpFeeRecipient,
      includePumpV2: args.includePumpV2,
    })),
  );

  // ---- SELL LEG ---------------------------------------------------------
  ixs.push(
    ...(await buildLeg({
      connection,
      user,
      token,
      opp,
      side: "sell",
      pumpFeeRecipient: args.pumpFeeRecipient,
      includePumpV2: args.includePumpV2,
    })),
  );

  // Unwrap leftover WSOL (recovers rent + residual wrap).
  if (needsWsol) {
    ixs.push(closeAtaIx(userWsolAta, user, user, TOKEN_PROGRAM_ID));
  }

  // Close the token ATA only when the buy leg is exact-out (Pump.fun /
  // PumpSwap), we created the ATA in this tx, and it was empty before.
  // Meteora is exact-in: leftover dust would make close fail and revert
  // the whole atomic arb — so we leave it and recover later via close-atas.
  const buyIsExactOut =
    opp.buy.venue === "pumpfun" || opp.buy.venue === "pumpswap";
  if (createdTokenAta && tokenAtaBalance === 0n && buyIsExactOut) {
    ixs.push(closeAtaIx(userTokenAta, user, user, token.tokenProgram));
  }

  // On-chain profit floor: wallet lamports after the tx must be
  //   start - network_fees + min_profit
  // Network fees (base + priority + tip) are deducted by the runtime,
  // so we compute the floor the wallet must still hold.
  const network =
    5_000n +
    (BigInt(args.cuLimit) * BigInt(args.cuPrice)) / 1_000_000n +
    opp.jitoTip;
  const minEndLamports =
    args.walletLamports - network + config.minProfitLamports;

  if (config.profitGuardProgramId) {
    ixs.push(
      buildProfitGuardIx(
        config.profitGuardProgramId,
        user,
        minEndLamports > 0n ? minEndLamports : 0n,
        0,
      ),
    );
  }

  if (opp.jitoTip > 0n) {
    ixs.push(buildJitoTipIx(user, opp.jitoTip));
  }

  return {
    ixs,
    opportunity: opp,
    minEndLamports,
    wrapLamports,
    createdTokenAta,
    createdWsolAta,
    cuLimit: args.cuLimit,
    cuPrice: args.cuPrice,
  };
}

async function buildLeg(args: {
  connection: Connection;
  user: PublicKey;
  token: TokenMeta;
  opp: ArbOpportunity;
  side: "buy" | "sell";
  pumpFeeRecipient: PublicKey;
  includePumpV2: boolean;
}): Promise<TransactionInstruction[]> {
  const pool = args.side === "buy" ? args.opp.buy : args.opp.sell;
  const tokens = args.opp.tokens;

  if (pool.venue === "pumpfun") {
    const curve = pool.extra.curve as BCS;
    const common = {
      user: args.user,
      mint: args.token.mint,
      token: args.token,
      curve,
      feeRecipient: args.pumpFeeRecipient,
      includeV2: args.includePumpV2,
    };
    if (args.side === "buy") {
      const exact = exactSolForPumpBuy(tokens, pool);
      const maxSol = applyBpsUp(exact, BigInt(config.slippageBps));
      return [buildPumpBuyIx({ ...common, tokensOut: tokens, maxSolCost: maxSol })];
    }
    const minSol = applySlippageDown(args.opp.solOut, config.slippageBps);
    // Economic floor: sell must return at least solIn + minProfit
    // (network fees are paid from the wallet, not from the swap output).
    const floor = args.opp.solIn + config.minProfitLamports;
    const minSolOut = minSol > floor ? minSol : floor;
    return [buildPumpSellIx({ ...common, tokensIn: tokens, minSolOut })];
  }

  if (pool.venue === "pumpswap") {
    const data = pool.extra.parsed as PumpSwapPoolData;
    const common = {
      pool: pool.address,
      data,
      user: args.user,
      token: args.token,
      feeRecipient:
        (pool.extra.feeRecipient as PublicKey) ?? pickAmmFeeRecipient(),
      baseReserve: pool.baseReserve,
      quoteReserve: pool.quoteReserve,
    };
    if (args.side === "buy") {
      const maxQuote = applyBpsUp(args.opp.solIn, BigInt(config.slippageBps));
      return [
        buildPumpSwapBuyIx({
          ...common,
          baseAmountOut: tokens,
          maxQuoteIn: maxQuote,
        }),
      ];
    }
    const minQuote = maxFloor(
      applySlippageDown(args.opp.solOut, config.slippageBps),
      args.opp.solIn + config.minProfitLamports,
    );
    return [
      buildPumpSwapSellIx({
        ...common,
        baseAmountIn: tokens,
        minQuoteOut: minQuote,
      }),
    ];
  }

  // Meteora DLMM / DAMM v2 — exact-in swaps via official SDK
  if (args.side === "buy") {
    const minOut = applySlippageDown(tokens, config.slippageBps);
    return buildMeteoraSwapIxs({
      connection: args.connection,
      pool,
      user: args.user,
      token: args.token,
      amountIn: applyBpsUp(args.opp.solIn, BigInt(config.slippageBps)),
      minOut,
      sellingMint: false,
    });
  }
  const minOut = maxFloor(
    applySlippageDown(args.opp.solOut, config.slippageBps),
    args.opp.solIn + config.minProfitLamports,
  );
  return buildMeteoraSwapIxs({
    connection: args.connection,
    pool,
    user: args.user,
    token: args.token,
    amountIn: tokens,
    minOut,
    sellingMint: true,
  });
}

function maxFloor(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
