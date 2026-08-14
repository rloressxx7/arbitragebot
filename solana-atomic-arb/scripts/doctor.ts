import { Connection, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { config, assertConfig, sol } from "../src/config.js";
import { loadWallet } from "../src/wallet.js";

async function main() {
  console.log("— config —");
  console.log("  dryRun        ", config.dryRun);
  console.log("  rpc           ", config.rpcUrl);
  console.log("  minProfit     ", sol(config.minProfitLamports), "SOL");
  console.log("  maxTrade      ", sol(config.maxSolPerTrade), "SOL");
  console.log("  jito          ", config.jitoEnabled);
  console.log("  profitGuard   ", config.profitGuardProgramId?.toBase58() ?? "(min_out only)");

  assertConfig();
  const w = loadWallet();
  console.log("  wallet        ", w.publicKey.toBase58());

  const c = new Connection(config.rpcUrl, "confirmed");
  const start = Date.now();
  const bal = await c.getBalance(w.publicKey, "confirmed");
  const slot = await c.getSlot("confirmed");
  const ms = Date.now() - start;
  console.log("— rpc —");
  console.log("  slot          ", slot);
  console.log("  rtt           ", ms, "ms");
  console.log("  balance       ", bal / LAMPORTS_PER_SOL, "SOL");

  if (ms > 400) {
    console.log("  WARN: RPC is slow for arb. Use a paid / staked endpoint.");
  }
  if (bal < Number(config.minWalletSol) + Number(config.maxSolPerTrade)) {
    console.log("  WARN: balance is tight vs MIN_WALLET_SOL + MAX_SOL_PER_TRADE.");
  }
  console.log("ok.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
