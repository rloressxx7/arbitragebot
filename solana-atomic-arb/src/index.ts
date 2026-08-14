import { config, assertConfig, sol } from "./config.js";
import { initLogger, log } from "./logger.js";
import { loadWallet } from "./wallet.js";
import { ArbEngine } from "./engine.js";
import { BOT_FILTER, BOT_VERSION } from "./version.js";

function banner() {
  const lines = [
    "",
    "  ============================================================",
    `  VERSION  ${BOT_VERSION}`,
    `  ${BOT_FILTER}`,
    "  YANLIS klasor = 'no python signal' / 'live NET>0 only'",
    "  DOGRU  klasor = satir: TAKE   ve  TAKE-ALL mid>0.5%",
    "  ============================================================",
    `  mode          ${config.dryRun ? "DRY RUN (no sends)" : "LIVE"}`,
    `  max / trade   ${sol(config.maxSolPerTrade)} SOL`,
    "",
  ];
  // eslint-disable-next-line no-console
  console.log(lines.join("\n"));
}

async function main() {
  initLogger(config.logFile);
  banner();
  assertConfig();

  const wallet = loadWallet();
  log.info("wallet loaded", { pubkey: wallet.publicKey.toBase58() });

  const engine = new ArbEngine(wallet);

  const shutdown = (sig: string) => {
    log.warn(`received ${sig}, stopping`);
    engine.stop();
    const s = engine.stats;
    log.info("session stats", {
      uptimeSec: Math.round((Date.now() - s.startedAt) / 1000),
      scans: s.scans,
      candidates: s.candidates,
      simulated: s.simulated,
      simFailed: s.simFailed,
      sent: s.sent,
      landed: s.landed,
      reverted: s.reverted,
      realizedProfitSol: sol(s.realizedProfit),
    });
    setTimeout(() => process.exit(0), 400);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await engine.start();
}

main().catch((e) => {
  log.error("fatal", e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
