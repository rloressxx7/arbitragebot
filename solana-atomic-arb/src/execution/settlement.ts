/**
 * On-chain trade verification.
 *
 * PnL is NEVER taken from Market Cap, DexScreener, or UI "avg price".
 * Only CONFIRMED transaction meta: pre/post SOL, pre/post token balances,
 * and parsed SPL/system transfers (so wrap, rent, vaults, fees split out).
 *
 * Atomic arb is one signature for both legs. BuySignature === SellSignature.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  ATA_RENT_LAMPORTS,
  JITO_TIP_ACCOUNTS,
  PUMP_FEE_RECIPIENTS_FALLBACK,
  SIGNATURE_FEE_LAMPORTS,
  WSOL_MINT,
} from "../constants.js";
import { formatSol, formatUnits } from "../math/units.js";
import { log } from "../logger.js";

export interface TradeVerification {
  ok: boolean;
  tokenMint: string;
  buySignature: string;
  sellSignature: string;
  tokensBought: bigint;
  tokensSold: bigint;
  leftoverTokens: bigint;
  solSpent: bigint;
  solReceived: bigint;
  networkFee: bigint;
  signatureFee: bigint;
  priorityFee: bigint;
  dexFee: bigint;
  rent: bigint;
  wsolWrap: bigint;
  wsolUnwrap: bigint;
  pricePerTokenBuy: number;
  pricePerTokenSell: number;
  executionPnl: bigint;
  executionPnlPct: number;
  walletPnl: bigint;
  walletPnlPct: number;
  executionPriceChangePct: number;
  mcAtBuy: string;
  mcAtSell: string;
  mcChangePct: string;
  warnings: string[];
  source: "transfers" | "balances" | "failed";
}

export interface Settlement {
  ok: boolean;
  signature: string;
  actualInputLamports: bigint;
  actualTokenOut: bigint;
  actualTokenSold: bigint;
  actualSolOut: bigint;
  actualNativeDelta: bigint;
  actualWsolDelta: bigint;
  actualFee: bigint;
  actualJitoTip: bigint;
  realizedNet: bigint;
  leftoverTokens: bigint;
  verification: TradeVerification;
}

const JITO = new Set(JITO_TIP_ACCOUNTS.map((k) => k.toBase58()));
const FEE_ACCTS = new Set(PUMP_FEE_RECIPIENTS_FALLBACK.map((k) => k.toBase58()));
const WSOL = WSOL_MINT.toBase58();

interface TokBal {
  mint: string;
  owner: string;
  amount: bigint;
}

function readTok(
  arr:
    | Array<{
        mint: string;
        owner: string;
        uiTokenAmount: { amount: string };
      }>
    | null
    | undefined,
): TokBal[] {
  return (arr ?? []).map((t) => ({
    mint: t.mint,
    owner: t.owner,
    amount: BigInt(t.uiTokenAmount.amount),
  }));
}

function sumOwnerMint(list: TokBal[], owner: string, mint: string): bigint {
  return list
    .filter((t) => t.owner === owner && t.mint === mint)
    .reduce((a, t) => a + t.amount, 0n);
}

function tokenUi(raw: bigint, decimals: number): number {
  if (raw === 0n) return 0;
  return Number(raw) / 10 ** decimals;
}

function solUi(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

function pct(num: number, den: number): number {
  if (!(den > 0) || !Number.isFinite(num) || !Number.isFinite(den)) return NaN;
  return (num / den) * 100;
}

function emptyVerification(
  signature: string,
  mint: string,
  extra: Partial<TradeVerification> = {},
): TradeVerification {
  return {
    ok: false,
    tokenMint: mint,
    buySignature: signature,
    sellSignature: signature,
    tokensBought: 0n,
    tokensSold: 0n,
    leftoverTokens: 0n,
    solSpent: 0n,
    solReceived: 0n,
    networkFee: 0n,
    signatureFee: 0n,
    priorityFee: 0n,
    dexFee: 0n,
    rent: 0n,
    wsolWrap: 0n,
    wsolUnwrap: 0n,
    pricePerTokenBuy: 0,
    pricePerTokenSell: 0,
    executionPnl: 0n,
    executionPnlPct: NaN,
    walletPnl: 0n,
    walletPnlPct: NaN,
    executionPriceChangePct: NaN,
    mcAtBuy: "n/a (not used in PnL)",
    mcAtSell: "n/a (not used in PnL)",
    mcChangePct: "n/a",
    warnings: [],
    source: "failed",
    ...extra,
  };
}

function finalizeVerification(v: TradeVerification, decimals: number): TradeVerification {
  const boughtUi = tokenUi(v.tokensBought, decimals);
  const soldUi = tokenUi(v.tokensSold, decimals);
  v.pricePerTokenBuy = boughtUi > 0 ? solUi(v.solSpent) / boughtUi : 0;
  v.pricePerTokenSell = soldUi > 0 ? solUi(v.solReceived) / soldUi : 0;
  // Priority is already inside meta.fee (networkFee). Do not subtract twice.
  v.executionPnl = v.solReceived - v.solSpent - v.networkFee - v.dexFee;
  v.executionPnlPct = pct(solUi(v.executionPnl), solUi(v.solSpent));
  v.walletPnlPct = pct(solUi(v.walletPnl), solUi(v.solSpent > 0n ? v.solSpent : 1n));
  v.executionPriceChangePct = pct(
    v.pricePerTokenSell - v.pricePerTokenBuy,
    v.pricePerTokenBuy,
  );
  if (v.tokensBought > 0n && v.tokensSold > 0n && v.tokensBought !== v.tokensSold) {
    const d = v.tokensBought - v.tokensSold;
    v.warnings.push(
      `token mismatch: bought ${v.tokensBought} sold ${v.tokensSold} leftover ${v.leftoverTokens} (Δ ${d})`,
    );
  }
  if (v.solSpent <= 0n && v.ok) {
    v.warnings.push("SOL spent not isolated from wrap/rent — wallet PnL still valid");
  }
  const mc = Number(v.mcChangePct);
  if (
    Number.isFinite(mc) &&
    Number.isFinite(v.executionPriceChangePct) &&
    Math.abs(mc - v.executionPriceChangePct) > 5
  ) {
    v.warnings.push(
      `PNL VERIFICATION WARNING: MC change ${mc.toFixed(2)}% vs execution price ${v.executionPriceChangePct.toFixed(2)}% — MC is display-only, PnL is on-chain fills`,
    );
  }
  if (
    Number.isFinite(v.executionPnlPct) &&
    Number.isFinite(v.walletPnlPct) &&
    Math.abs(v.executionPnlPct - v.walletPnlPct) > 5
  ) {
    v.warnings.push(
      `PNL VERIFICATION WARNING: execution ${v.executionPnlPct.toFixed(2)}% vs wallet ${v.walletPnlPct.toFixed(2)}% — leftover tokens, rent, or wrap residual`,
    );
  }
  return v;
}

export function settlementFromMeta(args: {
  signature: string;
  wallet: string;
  mint: string;
  decimals: number;
  meta: {
    fee: number;
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: Array<{
      mint: string;
      owner: string;
      uiTokenAmount: { amount: string };
    }>;
    postTokenBalances?: Array<{
      mint: string;
      owner: string;
      uiTokenAmount: { amount: string };
    }>;
  };
  accountKeys: string[];
  transfers?: ParsedXfer[];
  tokenAta?: string;
  wsolAta?: string;
}): Settlement {
  const { wallet, mint, meta, accountKeys, decimals } = args;
  const fee = BigInt(meta.fee ?? 0);
  const idx = accountKeys.indexOf(wallet);
  const preNat = idx >= 0 ? BigInt(meta.preBalances[idx] ?? 0) : 0n;
  const postNat = idx >= 0 ? BigInt(meta.postBalances[idx] ?? 0) : 0n;
  const nativeDelta = postNat - preNat;

  const preT = readTok(meta.preTokenBalances);
  const postT = readTok(meta.postTokenBalances);
  const preTok = sumOwnerMint(preT, wallet, mint);
  const postTok = sumOwnerMint(postT, wallet, mint);
  const preW = sumOwnerMint(preT, wallet, WSOL);
  const postW = sumOwnerMint(postT, wallet, WSOL);
  const leftover = postTok;
  const tokenDelta = postTok - preTok;
  const wsolDelta = postW - preW;

  let jito = 0n;
  for (let i = 0; i < accountKeys.length; i++) {
    const k = accountKeys[i]!;
    if (!JITO.has(k)) continue;
    const d = BigInt(meta.postBalances[i] ?? 0) - BigInt(meta.preBalances[i] ?? 0);
    if (d > 0n) jito += d;
  }

  let dexFee = 0n;
  for (let i = 0; i < accountKeys.length; i++) {
    const k = accountKeys[i]!;
    if (!FEE_ACCTS.has(k)) continue;
    const d = BigInt(meta.postBalances[i] ?? 0) - BigInt(meta.preBalances[i] ?? 0);
    if (d > 0n) dexFee += d;
  }

  // Rent: token/WSOL ATA appeared or vanished for this wallet.
  const hadTok = preT.some((t) => t.owner === wallet && t.mint === mint);
  const hasTok = postT.some((t) => t.owner === wallet && t.mint === mint);
  const hadW = preT.some((t) => t.owner === wallet && t.mint === WSOL);
  const hasW = postT.some((t) => t.owner === wallet && t.mint === WSOL);
  let rent = 0n;
  if (!hadTok && hasTok) rent += ATA_RENT_LAMPORTS;
  if (hadTok && !hasTok) rent -= ATA_RENT_LAMPORTS;
  if (!hadW && hasW) rent += ATA_RENT_LAMPORTS;
  if (hadW && !hasW) rent -= ATA_RENT_LAMPORTS;

  const signatureFee = SIGNATURE_FEE_LAMPORTS;
  const priorityFee = fee > signatureFee ? fee - signatureFee : 0n;
  const walletPnl = nativeDelta + wsolDelta;
  const ok = !meta.err;

  let tokensBought = 0n;
  let tokensSold = 0n;
  let solSpent = 0n;
  let solReceived = 0n;
  let wrap = 0n;
  let unwrap = 0n;
  let source: TradeVerification["source"] = "balances";

  if (args.transfers && args.transfers.length && args.tokenAta && args.wsolAta) {
    source = "transfers";
    const x = foldTransfersWithAtas(
      args.transfers,
      wallet,
      mint,
      args.tokenAta,
      args.wsolAta,
    );
    tokensBought = x.tokensIn;
    tokensSold = x.tokensOut;
    solSpent = x.wsolOut + x.nativeOutSwap;
    solReceived = x.wsolIn + x.nativeInSwap;
    wrap = x.wrap;
    unwrap = x.unwrap;
    if (x.dexFee > dexFee) dexFee = x.dexFee;
  } else {
    // Vault-side inference (no parsed ixs): non-wallet token accounts.
    let poolTokDown = 0n;
    let poolTokUp = 0n;
    let poolWsolUp = 0n;
    let poolWsolDown = 0n;
    const owners = new Set([...preT, ...postT].map((t) => `${t.owner}:${t.mint}`));
    for (const key of owners) {
      const [owner, m] = key.split(":");
      if (!owner || !m || owner === wallet) continue;
      const pre = sumOwnerMint(preT, owner, m);
      const post = sumOwnerMint(postT, owner, m);
      const d = post - pre;
      if (m === mint) {
        if (d < 0n) poolTokDown += -d;
        if (d > 0n) poolTokUp += d;
      }
      if (m === WSOL) {
        if (d > 0n) poolWsolUp += d;
        if (d < 0n) poolWsolDown += -d;
      }
    }
    tokensBought = poolTokDown > 0n ? poolTokDown : tokenDelta > 0n ? tokenDelta : 0n;
    tokensSold = poolTokUp > 0n ? poolTokUp : tokenDelta < 0n ? -tokenDelta : 0n;
    solSpent = poolWsolUp;
    solReceived = poolWsolDown;
    // Full cycle, WSOL ATA closed: residual WSOL is 0; native holds the result.
    if (solSpent === 0n && solReceived === 0n && wsolDelta !== 0n) {
      if (wsolDelta < 0n) solSpent = -wsolDelta;
      else solReceived = wsolDelta;
    }
  }

  if (!ok) {
    const v = emptyVerification(args.signature, mint, {
      networkFee: fee,
      signatureFee,
      priorityFee,
      leftoverTokens: leftover,
      walletPnl,
      warnings: ["tx failed — PnL not recorded"],
      source: "failed",
    });
    return packSettlement(args.signature, nativeDelta, wsolDelta, fee, jito, leftover, v, decimals);
  }

  const v = finalizeVerification(
    {
      ok: true,
      tokenMint: mint,
      buySignature: args.signature,
      sellSignature: args.signature,
      tokensBought,
      tokensSold,
      leftoverTokens: leftover,
      solSpent,
      solReceived,
      networkFee: fee,
      signatureFee,
      priorityFee,
      dexFee,
      rent,
      wsolWrap: wrap,
      wsolUnwrap: unwrap,
      pricePerTokenBuy: 0,
      pricePerTokenSell: 0,
      executionPnl: 0n,
      executionPnlPct: NaN,
      walletPnl,
      walletPnlPct: NaN,
      executionPriceChangePct: NaN,
      mcAtBuy: "n/a (not used in PnL)",
      mcAtSell: "n/a (not used in PnL)",
      mcChangePct: "n/a",
      warnings: [],
      source,
    },
    decimals,
  );

  return packSettlement(args.signature, nativeDelta, wsolDelta, fee, jito, leftover, v, decimals);
}

function packSettlement(
  signature: string,
  nativeDelta: bigint,
  wsolDelta: bigint,
  fee: bigint,
  jito: bigint,
  leftover: bigint,
  v: TradeVerification,
  _decimals: number,
): Settlement {
  return {
    ok: v.ok,
    signature,
    actualInputLamports: v.solSpent,
    actualTokenOut: v.tokensBought,
    actualTokenSold: v.tokensSold,
    actualSolOut: v.solReceived,
    actualNativeDelta: nativeDelta,
    actualWsolDelta: wsolDelta,
    actualFee: fee,
    actualJitoTip: jito,
    // Wallet economic result (native + leftover WSOL). Not MC. Not quote.
    realizedNet: v.walletPnl,
    leftoverTokens: leftover,
    verification: v,
  };
}

export interface ParsedXfer {
  kind: "spl" | "system" | "close";
  mint?: string;
  source: string;
  destination: string;
  authority?: string;
  amount: bigint;
}

/**
 * Classify parsed transfers using known ATA addresses.
 */
export interface FoldedTransfers {
  tokensIn: bigint;
  tokensOut: bigint;
  wsolIn: bigint;
  wsolOut: bigint;
  nativeOutSwap: bigint;
  nativeInSwap: bigint;
  wrap: bigint;
  unwrap: bigint;
  dexFee: bigint;
}

export function foldTransfersWithAtas(
  xfers: ParsedXfer[],
  wallet: string,
  mint: string,
  tokenAta: string,
  wsolAta: string,
): FoldedTransfers {
  let tokensIn = 0n;
  let tokensOut = 0n;
  let wsolIn = 0n;
  let wsolOut = 0n;
  let nativeOutSwap = 0n;
  let nativeInSwap = 0n;
  let wrap = 0n;
  let unwrap = 0n;
  let dexFee = 0n;

  for (const x of xfers) {
    if (x.kind === "close") {
      if (x.source === wsolAta && x.destination === wallet) unwrap += x.amount;
      continue;
    }
    if (x.kind === "system") {
      if (x.source === wallet && x.destination === wsolAta) {
        wrap += x.amount;
        continue;
      }
      if (x.source === wallet && x.destination !== wsolAta && !JITO.has(x.destination)) {
        if (FEE_ACCTS.has(x.destination)) dexFee += x.amount;
        else nativeOutSwap += x.amount; // pump.fun curve etc.
      }
      if (x.destination === wallet && x.source !== wsolAta) {
        nativeInSwap += x.amount;
      }
      if (FEE_ACCTS.has(x.destination) && x.source !== wallet) {
        dexFee += x.amount;
      }
      continue;
    }
    if (x.kind !== "spl") continue;
    const m = x.mint ?? "";
    if (m === mint) {
      if (x.destination === tokenAta) tokensIn += x.amount;
      if (x.source === tokenAta) tokensOut += x.amount;
    }
    if (m === WSOL || x.source === wsolAta || x.destination === wsolAta) {
      if (x.source === wsolAta && x.destination !== wallet) {
        if (FEE_ACCTS.has(x.destination) || FEE_ACCTS.has(x.authority ?? "")) {
          dexFee += x.amount;
        } else {
          wsolOut += x.amount;
        }
      }
      if (x.destination === wsolAta && x.source !== wallet) {
        wsolIn += x.amount;
      }
    }
  }
  return {
    tokensIn,
    tokensOut,
    wsolIn,
    wsolOut,
    nativeOutSwap,
    nativeInSwap,
    wrap,
    unwrap,
    dexFee,
  };
}

export function logSettlement(s: Settlement, decimals: number) {
  const v = s.verification;
  const lines = [
    "TRADE VERIFICATION",
    `Token Mint:              ${v.tokenMint}`,
    `Buy Signature:           ${v.buySignature}`,
    `Sell Signature:          ${v.sellSignature}`,
    `Tokens Bought:           ${formatUnits(v.tokensBought, decimals)}`,
    `Tokens Sold:             ${formatUnits(v.tokensSold, decimals)}`,
    `SOL Spent:               ${formatSol(v.solSpent)}`,
    `SOL Received:            ${formatSol(v.solReceived)}`,
    `Network Fee:             ${formatSol(v.networkFee)}`,
    `Priority Fee:            ${formatSol(v.priorityFee)}`,
    `DEX Fee:                 ${formatSol(v.dexFee)}`,
    `Rent:                    ${formatSol(v.rent)}`,
    `WSOL Wrap/Unwrap:        ${formatSol(v.wsolWrap)} / ${formatSol(v.wsolUnwrap)}`,
    `Price Per Token BUY:     ${v.pricePerTokenBuy || 0} SOL`,
    `Price Per Token SELL:    ${v.pricePerTokenSell || 0} SOL`,
    `Execution PnL:           ${formatSol(v.executionPnl)} SOL`,
    `Execution PnL %:         ${fmtPct(v.executionPnlPct)}`,
    `MC at Buy:               ${v.mcAtBuy}`,
    `MC at Sell:              ${v.mcAtSell}`,
    `MC Change %:             ${v.mcChangePct}`,
    `Execution Price Change %:${fmtPct(v.executionPriceChangePct)}`,
    `Net Wallet PnL:          ${formatSol(v.walletPnl)} SOL`,
    `Net Wallet PnL %:        ${fmtPct(v.walletPnlPct)}`,
    `Source:                  ${v.source}`,
    `Leftover tokens:         ${formatUnits(v.leftoverTokens, decimals)}`,
  ];
  if (v.warnings.length) {
    lines.push("PNL VERIFICATION WARNING");
    for (const w of v.warnings) lines.push(`  - ${w}`);
  }
  log.profit(lines.join("\n"));
}

function fmtPct(n: number): string {
  if (!Number.isFinite(n)) return "n/a";
  return `${n.toFixed(4)}%`;
}

type ParsedIx = {
  program?: string;
  programId?: string | { toBase58?: () => string };
  parsed?: {
    type?: string;
    info?: Record<string, unknown>;
  };
  innerInstructions?: unknown;
};

function pk(v: unknown): string {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object" && v && "toBase58" in v && typeof (v as { toBase58: () => string }).toBase58 === "function") {
    return (v as { toBase58: () => string }).toBase58();
  }
  if (typeof v === "object" && v && "pubkey" in v) return pk((v as { pubkey: unknown }).pubkey);
  return String(v);
}

function collectParsedIxs(tx: {
  transaction?: { message?: { instructions?: ParsedIx[] } };
  meta?: {
    innerInstructions?: Array<{ instructions?: ParsedIx[] }>;
  };
}): ParsedIx[] {
  const out: ParsedIx[] = [];
  for (const ix of tx.transaction?.message?.instructions ?? []) out.push(ix);
  for (const inner of tx.meta?.innerInstructions ?? []) {
    for (const ix of inner.instructions ?? []) out.push(ix);
  }
  return out;
}

export function parsedIxsToTransfers(ixs: ParsedIx[]): ParsedXfer[] {
  const out: ParsedXfer[] = [];
  for (const ix of ixs) {
    const parsed = ix.parsed;
    if (!parsed?.type || !parsed.info) continue;
    const info = parsed.info;
    const t = parsed.type;
    if (t === "transfer" && info.lamports !== undefined && !info.mint) {
      out.push({
        kind: "system",
        source: pk(info.source),
        destination: pk(info.destination),
        amount: BigInt(info.lamports as number | string),
      });
      continue;
    }
    if (t === "transfer" || t === "transferChecked") {
      const amt =
        info.tokenAmount && typeof info.tokenAmount === "object"
          ? String((info.tokenAmount as { amount?: string }).amount ?? "0")
          : String(info.amount ?? "0");
      out.push({
        kind: "spl",
        mint: info.mint ? pk(info.mint) : undefined,
        source: pk(info.source),
        destination: pk(info.destination),
        authority: info.authority ? pk(info.authority) : undefined,
        amount: BigInt(amt || "0"),
      });
      continue;
    }
    if (t === "closeAccount") {
      out.push({
        kind: "close",
        source: pk(info.account ?? info.source),
        destination: pk(info.destination),
        amount: 0n,
      });
    }
  }
  return out;
}

export async function fetchSettlement(
  connection: Connection,
  signature: string,
  wallet: PublicKey,
  mint: PublicKey,
  decimals: number,
): Promise<Settlement | null> {
  try {
    const parsed = await connection.getParsedTransaction(signature, {
      maxSupportedTransactionVersion: 0,
      commitment: "confirmed",
    });
    if (!parsed?.meta) return null;
    if (parsed.meta.err) {
      const v = emptyVerification(signature, mint.toBase58(), {
        networkFee: BigInt(parsed.meta.fee ?? 0),
        warnings: ["tx failed / not confirmed success — PnL not recorded"],
        source: "failed",
      });
      log.profit("TRADE VERIFICATION\n  tx failed — PnL not recorded\n  " + signature);
      return {
        ok: false,
        signature,
        actualInputLamports: 0n,
        actualTokenOut: 0n,
        actualTokenSold: 0n,
        actualSolOut: 0n,
        actualNativeDelta: 0n,
        actualWsolDelta: 0n,
        actualFee: BigInt(parsed.meta.fee ?? 0),
        actualJitoTip: 0n,
        realizedNet: 0n,
        leftoverTokens: 0n,
        verification: v,
      };
    }

    const msg = parsed.transaction.message;
    const accountKeys: string[] = [];
    const keys = (
      msg as unknown as {
        accountKeys?: Array<string | { pubkey: PublicKey | string }>;
      }
    ).accountKeys;
    if (Array.isArray(keys)) {
      for (const k of keys) {
        if (typeof k === "string") accountKeys.push(k);
        else accountKeys.push(pk(k.pubkey ?? k));
      }
    }
    if (parsed.meta.loadedAddresses) {
      for (const k of parsed.meta.loadedAddresses.writable ?? []) {
        accountKeys.push(new PublicKey(k).toBase58());
      }
      for (const k of parsed.meta.loadedAddresses.readonly ?? []) {
        accountKeys.push(new PublicKey(k).toBase58());
      }
    }

    const wsolAta = getAssociatedTokenAddressSync(WSOL_MINT, wallet, true, TOKEN_PROGRAM_ID);
    let tokenAta: PublicKey;
    try {
      const mintAcc = await connection.getAccountInfo(mint, "confirmed");
      const tokProg = mintAcc?.owner ?? TOKEN_PROGRAM_ID;
      tokenAta = getAssociatedTokenAddressSync(mint, wallet, true, tokProg);
    } catch {
      tokenAta = getAssociatedTokenAddressSync(mint, wallet, true);
    }

    const xfers = parsedIxsToTransfers(collectParsedIxs(parsed as never));
    const folded = foldTransfersWithAtas(
      xfers,
      wallet.toBase58(),
      mint.toBase58(),
      tokenAta.toBase58(),
      wsolAta.toBase58(),
    );

    // Rebuild transfer list with amounts for close (rent from native delta on dest).
    const transfers: ParsedXfer[] = xfers.map((x) => {
      if (x.kind === "close" && x.destination === wallet.toBase58()) {
        // amount unknown from parse; leave 0 — unwrap inferred via WSOL ATA close + native
        return x;
      }
      return x;
    });

    const s = settlementFromMeta({
      signature,
      wallet: wallet.toBase58(),
      mint: mint.toBase58(),
      decimals,
      accountKeys,
      meta: {
        fee: parsed.meta.fee,
        err: parsed.meta.err,
        preBalances: parsed.meta.preBalances,
        postBalances: parsed.meta.postBalances,
        preTokenBalances: parsed.meta.preTokenBalances as Settlement extends never
          ? never
          : Array<{ mint: string; owner: string; uiTokenAmount: { amount: string } }>,
        postTokenBalances: parsed.meta.postTokenBalances as Array<{
          mint: string;
          owner: string;
          uiTokenAmount: { amount: string };
        }>,
      },
      transfers: [
        ...transfers,
        // inject folded numbers via a synthetic path — settlementFromMeta uses foldTransfers
        // so pass transfers and also overlay folded if parse missed mint on WSOL transfers
      ],
    });

    // Overlay ATA-aware fold (mint often missing on raw transfer).
    if (folded.tokensIn > 0n || folded.tokensOut > 0n || folded.wsolOut > 0n || folded.wsolIn > 0n) {
      s.verification.tokensBought = folded.tokensIn || s.verification.tokensBought;
      s.verification.tokensSold = folded.tokensOut || s.verification.tokensSold;
      s.verification.solSpent = folded.wsolOut + folded.nativeOutSwap || s.verification.solSpent;
      s.verification.solReceived = folded.wsolIn + folded.nativeInSwap || s.verification.solReceived;
      s.verification.wsolWrap = folded.wrap;
      s.verification.wsolUnwrap = folded.unwrap;
      if (folded.dexFee > s.verification.dexFee) s.verification.dexFee = folded.dexFee;
      s.verification.source = "transfers";
      finalizeVerification(s.verification, decimals);
      s.actualInputLamports = s.verification.solSpent;
      s.actualTokenOut = s.verification.tokensBought;
      s.actualTokenSold = s.verification.tokensSold;
      s.actualSolOut = s.verification.solReceived;
      s.realizedNet = s.verification.walletPnl;
    }

    return s;
  } catch (e) {
    log.debug("settlement fetch failed", String(e));
    return null;
  }
}
