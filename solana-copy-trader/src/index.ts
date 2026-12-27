import "dotenv/config";
import fs from "node:fs";
import WebSocket from "ws";
import bs58 from "bs58";
import { Connection, Keypair, VersionedTransaction } from "@solana/web3.js";

const TARGET = required("TARGET_WALLET");
const STREAM_URL = process.env.PUMPAPI_STREAM_URL ?? "wss://stream.pumpapi.io/";
const TRADE_URL = process.env.PUMPAPI_TRADE_URL ?? "https://api.pumpapi.io";
const BUY_SOL = numberEnv("BUY_AMOUNT_SOL", 0.05);
const SLIPPAGE = numberEnv("SLIPPAGE_PERCENT", 20);
const PRIORITY_FEE = numberEnv("PRIORITY_FEE_SOL", 0.00005);
const DRY_RUN = (process.env.DRY_RUN ?? "true").toLowerCase() !== "false";
const LIVE = process.env.ENABLE_LIVE === "true";
const MAX_OPEN = numberEnv("MAX_OPEN_POSITIONS", 5);
const MAX_DAILY = numberEnv("MAX_DAILY_BUYS", 10);
const STATE_FILE = process.env.STATE_FILE ?? "state.json";
const WSOL = "So11111111111111111111111111111111111111112";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required env: ${name}`);
  return value;
}
function numberEnv(name: string, fallback: number): number {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid ${name}`);
  return n;
}
type Position = { mint: string; openedAt: number };
type State = { seen: string[]; positions: Record<string, Position>; daily: { date: string; buys: number } };
function loadState(): State {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as State; }
  catch { return { seen: [], positions: {}, daily: { date: new Date().toISOString().slice(0, 10), buys: 0 } }; }
}
const state = loadState();
function save() { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 }); }
function log(message: string, data?: unknown) { console.log(new Date().toISOString(), message, data ?? ""); }
function asRecord(v: unknown): Record<string, unknown> { return v && typeof v === "object" ? v as Record<string, unknown> : {}; }

type TradeEvent = {
  signature?: string; action?: string; txSigner?: string; mint?: string; poolId?: string;
  tokenAmount?: number; quoteAmount?: number; preBalances?: unknown; postBalances?: unknown;
  breakdown?: unknown[]; tradersInvolved?: Record<string, unknown>; [k: string]: unknown;
};
function targetTrades(ev: TradeEvent): Array<{ action: "buy" | "sell"; tokenAmount?: number }> {
  const rows = Array.isArray(ev.breakdown) ? ev.breakdown.map(asRecord) : [];
  const matched = rows.filter(row => row.trader === TARGET && (row.action === "buy" || row.action === "sell"));
  if (matched.length) {
    const totals = new Map<"buy" | "sell", number>();
    for (const row of matched) {
      const action = row.action as "buy" | "sell";
      totals.set(action, (totals.get(action) ?? 0) + Number(row.tokenAmount ?? 0));
    }
    return [...totals].map(([action, tokenAmount]) => ({ action, tokenAmount }));
  }
  // txSigner is only a fallback for older/simple event shapes. Current docs say
  // tradersInvolved/breakdown is authoritative for copy-trading attribution.
  if (ev.txSigner === TARGET && (ev.action === "buy" || ev.action === "sell")) {
    return [{ action: ev.action, tokenAmount: Number(ev.tokenAmount) }];
  }
  return [];
}
function tokenBalance(balances: unknown, wallet: string, mint: string): number | undefined {
  const entry = asRecord(asRecord(balances)[wallet]);
  const raw = entry[mint];
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

async function pumpApiLocalTrade(action: "buy" | "sell", mint: string, amount: number | string, quote: boolean) {
  if (DRY_RUN || !LIVE) {
    log("DRY-RUN intent", { action, mint, amount, denominatedInQuote: quote });
    return;
  }
  const secret = required("COPY_WALLET_SECRET_KEY");
  const publicKey = required("COPY_WALLET_PUBLIC_KEY");
  const rpcUrl = required("RPC_URL");
  const signer = Keypair.fromSecretKey(bs58.decode(secret));
  if (signer.publicKey.toBase58() !== publicKey) throw new Error("COPY_WALLET_PUBLIC_KEY does not match local secret key");

  const response = await fetch(TRADE_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      publicKey, action, mint, quoteMint: WSOL, amount,
      denominatedInQuote: quote ? "true" : "false",
      slippage: SLIPPAGE, priorityFee: PRIORITY_FEE,
    }),
  });
  if (!response.ok) throw new Error(`PumpAPI trade request failed: HTTP ${response.status} ${await response.text()}`);
  const raw = new Uint8Array(await response.arrayBuffer());
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(raw); }
  catch { throw new Error("PumpAPI did not return a supported unsigned VersionedTransaction; live trade aborted."); }
  const requiredSigners = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);
  if (!requiredSigners.some(key => key.equals(signer.publicKey))) throw new Error("Unsigned transaction does not require the configured copy wallet; aborted.");
  tx.sign([signer]);
  const connection = new Connection(rpcUrl, "confirmed");
  const signature = await connection.sendTransaction(tx, { maxRetries: 3, preflightCommitment: "confirmed" });
  log("LIVE transaction sent", { action, mint, signature, solscan: `https://solscan.io/tx/${signature}` });
  const confirmation = await connection.confirmTransaction(signature, "confirmed");
  if (confirmation.value.err) throw new Error(`Transaction failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
}

async function handleEvent(ev: TradeEvent) {
  const signature = String(ev.signature ?? "");
  const mint = String(ev.mint ?? "");
  if (!signature || !mint || mint === WSOL) return;
  const trades = targetTrades(ev);
  for (let i = 0; i < trades.length; i++) {
    const trade = trades[i]!;
    // A single Solana signature can emit several stream events. Never dedupe by
    // signature alone: keep one key per signature + mint + action + breakdown row.
    const eventKey = [signature, mint, trade.action].join(":");
    if (state.seen.includes(eventKey)) continue;
    state.seen.push(eventKey);
    if (state.seen.length > 10000) state.seen.splice(0, state.seen.length - 10000);
    save();

    if (trade.action === "buy") {
      const date = new Date().toISOString().slice(0, 10);
      if (state.daily.date !== date) state.daily = { date, buys: 0 };
      if (state.daily.buys >= MAX_DAILY) { log("SKIP daily buy cap", { signature, mint }); continue; }
      if (Object.keys(state.positions).length >= MAX_OPEN && !state.positions[mint]) { log("SKIP open position cap", { signature, mint }); continue; }
      if (state.positions[mint]) { log("SKIP duplicate open position", { signature, mint }); continue; }
      log("TARGET BUY detected", { signature, mint, targetTokenAmount: trade.tokenAmount });
      await pumpApiLocalTrade("buy", mint, BUY_SOL, true);
      state.positions[mint] = { mint, openedAt: Date.now() };
      state.daily.buys++;
      save();
      continue;
    }

    const before = tokenBalance(ev.preBalances, TARGET, mint);
    const after = tokenBalance(ev.postBalances, TARGET, mint);
    if (before === undefined || after === undefined || before <= 0 || after >= before) {
      log("SKIP target sell: missing/invalid target balance delta; refusing to guess", { signature, mint, before, after });
      continue;
    }
    const fraction = Math.min(1, Math.max(0, (before - after) / before));
    const position = state.positions[mint];
    if (!position) { log("SKIP target sell: no tracked copy position", { signature, mint, fraction }); continue; }
    const percent = `${(fraction * 100).toFixed(4)}%`;
    log("TARGET SELL detected", { signature, mint, targetSoldFraction: percent });
    // PumpAPI percentage sells apply to this wallet's current token balance.
    // Use a dedicated, initially empty copy wallet so unrelated holdings are not sold.
    await pumpApiLocalTrade("sell", mint, percent, false);
    if (fraction >= 0.9999) delete state.positions[mint];
    save();
  }
}

function connect() {
  log("Connecting to PumpAPI stream", { url: STREAM_URL, target: TARGET, dryRun: DRY_RUN || !LIVE, buySol: BUY_SOL });
  const ws = new WebSocket(STREAM_URL);
  ws.on("open", () => log("PumpAPI stream connected"));
  ws.on("message", data => {
    try {
      const parsed = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data)) as TradeEvent | TradeEvent[];
      for (const ev of Array.isArray(parsed) ? parsed : [parsed]) {
        void handleEvent(ev).catch(err => log("EVENT ERROR (no fallback)", String(err)));
      }
    } catch (err) { log("Invalid stream frame", String(err)); }
  });
  ws.on("error", err => log("WebSocket error", err.message));
  ws.on("close", () => { log("Stream closed; reconnecting in 2s"); setTimeout(connect, 2000); });
}

if (!DRY_RUN && !LIVE) throw new Error("Refusing to trade: explicitly set ENABLE_LIVE=true, or keep DRY_RUN=true.");
if (BUY_SOL !== 0.05) log("NOTICE: configured buy size differs from requested 0.05 SOL", { BUY_SOL });
connect();
