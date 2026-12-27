import "dotenv/config";
import fs from "node:fs";
import WebSocket from "ws";
import bs58 from "bs58";
import { Connection, Keypair, VersionedTransaction } from "@solana/web3.js";

const TARGET = required("TARGET_WALLET");
const STREAM_URL = process.env.PUMPAPI_STREAM_URL ?? "wss://stream.pumpapi.io/";
const TRADE_URL = process.env.PUMPAPI_TRADE_URL ?? "https://api.pumpapi.io";
const BUY_SOL = numberEnv("BUY_AMOUNT_SOL", 0.05);
const SLIPPAGE = numberEnv("SLIPPAGE_PERCENT", 15);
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
type Position = { mint: string; openedAt: number; targetBalance?: number };
type State = { seen: string[]; positions: Record<string, Position>; daily: { date: string; buys: number } };
function loadState(): State {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as State; }
  catch { return { seen: [], positions: {}, daily: { date: new Date().toISOString().slice(0, 10), buys: 0 } }; }
}
const state = loadState();
function save() { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 }); }
function log(message: string, data?: unknown) { console.log(new Date().toISOString(), message, data ?? ""); }

function asRecord(v: unknown): Record<string, unknown> { return v && typeof v === "object" ? v as Record<string, unknown> : {}; }
function walletTokenBalance(balances: unknown, wallet: string, mint: string): number | undefined {
  const walletEntry = asRecord(asRecord(balances)[wallet]);
  const raw = walletEntry[mint];
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
type TradeEvent = { signature?: string; action?: string; txSigner?: string; mint?: string; tokenAmount?: number; quoteAmount?: number; preBalances?: unknown; postBalances?: unknown; breakdown?: unknown[]; [k: string]: unknown };
function extractTargetTrade(ev: TradeEvent): { action: "buy" | "sell"; tokenAmount?: number } | undefined {
  const directAction = String(ev.action ?? "").toLowerCase();
  if (ev.txSigner === TARGET && (directAction === "buy" || directAction === "sell")) {
    return { action: directAction, tokenAmount: Number(ev.tokenAmount) };
  }
  if (Array.isArray(ev.breakdown)) {
    const row = ev.breakdown.map(asRecord).find(x => (x.trader === TARGET) && (x.action === "buy" || x.action === "sell"));
    if (row) return { action: row.action as "buy" | "sell", tokenAmount: Number(row.tokenAmount) };
  }
  return undefined;
}

async function pumpApiLocalTrade(action: "buy" | "sell", mint: string, amount: number | string, quote: boolean) {
  if (DRY_RUN || !LIVE) { log("DRY-RUN intent", { action, mint, amount, denominatedInQuote: quote }); return; }
  const secret = required("COPY_WALLET_SECRET_KEY");
  const publicKey = required("COPY_WALLET_PUBLIC_KEY");
  const rpcUrl = required("RPC_URL");
  const signer = Keypair.fromSecretKey(bs58.decode(secret));
  if (signer.publicKey.toBase58() !== publicKey) throw new Error("COPY_WALLET_PUBLIC_KEY does not match local secret key");

  const response = await fetch(TRADE_URL, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ publicKey, action, mint, quoteMint: WSOL, amount,
      denominatedInQuote: quote ? "true" : "false", slippage: SLIPPAGE, priorityFee: PRIORITY_FEE }),
  });
  if (!response.ok) throw new Error(`PumpAPI trade request failed: HTTP ${response.status} ${await response.text()}`);
  const raw = new Uint8Array(await response.arrayBuffer());
  // Local mode must return raw unsigned transaction bytes. Never fall back to Lightning.
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(raw); }
  catch { throw new Error("PumpAPI response is not a supported unsigned VersionedTransaction; live trade aborted."); }
  const requiredSigners = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);
  if (!requiredSigners.some(key => key.equals(signer.publicKey))) throw new Error("Unsigned transaction does not require the configured copy wallet; aborted.");
  tx.sign([signer]);
  const connection = new Connection(rpcUrl, "confirmed");
  const signature = await connection.sendTransaction(tx, { maxRetries: 3, preflightCommitment: "confirmed" });
  log("LIVE transaction sent", { action, mint, signature, solscan: `https://solscan.io/tx/${signature}` });
  await connection.confirmTransaction(signature, "confirmed");
}

async function handleEvent(ev: TradeEvent) {
  const signature = String(ev.signature ?? "");
  const mint = String(ev.mint ?? "");
  if (!signature || !mint || mint === WSOL || state.seen.includes(signature)) return;
  const trade = extractTargetTrade(ev);
  if (!trade) return;
  state.seen.push(signature);
  if (state.seen.length > 5000) state.seen.splice(0, state.seen.length - 5000);
  save();

  if (trade.action === "buy") {
    const date = new Date().toISOString().slice(0, 10);
    if (state.daily.date !== date) state.daily = { date, buys: 0 };
    if (state.daily.buys >= MAX_DAILY) return log("SKIP daily buy cap", { signature, mint });
    if (Object.keys(state.positions).length >= MAX_OPEN && !state.positions[mint]) return log("SKIP open position cap", { signature, mint });
    if (state.positions[mint]) return log("SKIP duplicate open position", { signature, mint });
    log("TARGET BUY detected", { signature, mint, targetTokenAmount: trade.tokenAmount });
    await pumpApiLocalTrade("buy", mint, BUY_SOL, true);
    state.positions[mint] = { mint, openedAt: Date.now() };
    state.daily.buys++;
    save();
    return;
  }

  const before = walletTokenBalance(ev.preBalances, TARGET, mint);
  const after = walletTokenBalance(ev.postBalances, TARGET, mint);
  if (before === undefined || after === undefined || before <= 0 || after >= before) {
    return log("SKIP target sell: missing/invalid balance delta; refusing to guess", { signature, mint, before, after });
  }
  const fraction = Math.min(1, Math.max(0, (before - after) / before));
  if (fraction <= 0) return;
  const position = state.positions[mint];
  if (!position) return log("SKIP target sell: no tracked copy position", { signature, mint, fraction });
  const pct = `${(fraction * 100).toFixed(4)}%`;
  log("TARGET SELL detected", { signature, mint, targetSoldFraction: pct });
  await pumpApiLocalTrade("sell", mint, pct, false);
  if (fraction >= 0.9999) delete state.positions[mint];
  save();
}

function connect() {
  log("Connecting to PumpAPI stream", { url: STREAM_URL, target: TARGET, dryRun: DRY_RUN || !LIVE, buySol: BUY_SOL });
  const ws = new WebSocket(STREAM_URL);
  ws.on("open", () => log("PumpAPI stream connected"));
  ws.on("message", data => {
    try {
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      const parsed = JSON.parse(text) as TradeEvent | TradeEvent[];
      const events = Array.isArray(parsed) ? parsed : [parsed];
      for (const ev of events) void handleEvent(ev).catch(err => log("EVENT ERROR (no fallback)", String(err)));
    } catch (err) { log("Invalid stream frame", String(err)); }
  });
  ws.on("error", err => log("WebSocket error", err.message));
  ws.on("close", () => { log("Stream closed; reconnecting in 2s"); setTimeout(connect, 2000); });
}

if (!DRY_RUN && !LIVE) throw new Error("Refusing to trade: set ENABLE_LIVE=true explicitly, or keep DRY_RUN=true.");
if (BUY_SOL !== 0.05) log("NOTICE: configured buy size differs from requested 0.05 SOL", { BUY_SOL });
connect();
