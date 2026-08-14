import type { PoolRef, Quote } from "../types.js";
import { quotePumpBuy, quotePumpSell } from "./pumpfun.js";
import { quotePumpSwapBuy, quotePumpSwapSell } from "./pumpswap.js";
import { quoteMeteoraBuy, quoteMeteoraSell } from "./meteora.js";
import { quoteRaydiumBuy, quoteRaydiumSell } from "./raydium.js";

export function quoteBuy(solIn: bigint, pool: PoolRef): Quote {
  switch (pool.venue) {
    case "pumpfun":
      return quotePumpBuy(solIn, pool);
    case "pumpswap":
      return quotePumpSwapBuy(solIn, pool);
    case "meteora-dlmm":
    case "meteora-damm-v2":
      return quoteMeteoraBuy(solIn, pool);
    case "raydium":
      return quoteRaydiumBuy(solIn, pool);
  }
}

export function quoteSell(tokensIn: bigint, pool: PoolRef): Quote {
  switch (pool.venue) {
    case "pumpfun":
      return quotePumpSell(tokensIn, pool);
    case "pumpswap":
      return quotePumpSwapSell(tokensIn, pool);
    case "meteora-dlmm":
    case "meteora-damm-v2":
      return quoteMeteoraSell(tokensIn, pool);
    case "raydium":
      return quoteRaydiumSell(tokensIn, pool);
  }
}
