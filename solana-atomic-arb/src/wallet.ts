import fs from "node:fs";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { config } from "./config.js";

export function loadWallet(): Keypair {
  if (config.privateKey) {
    const raw = config.privateKey.trim();
    if (raw.startsWith("[")) {
      const arr = JSON.parse(raw) as number[];
      return Keypair.fromSecretKey(Uint8Array.from(arr));
    }
    return Keypair.fromSecretKey(bs58.decode(raw));
  }
  if (config.keypairPath) {
    const txt = fs.readFileSync(config.keypairPath, "utf8").trim();
    if (txt.startsWith("[")) {
      const arr = JSON.parse(txt) as number[];
      return Keypair.fromSecretKey(Uint8Array.from(arr));
    }
    return Keypair.fromSecretKey(bs58.decode(txt));
  }
  throw new Error("No wallet configured");
}
