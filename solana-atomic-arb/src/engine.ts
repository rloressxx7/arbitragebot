import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { config, executeArmed, sol, tuneForWallet } from "./config.js";
import { log } from "./logger.js";
import type {
  ArbOpportunity,
  EngineStats,
  PoolRef,
  TokenMeta,
  VenueId,
} from "./types.js";
import { PUMP_GLOBAL, WSOL_MINT } from "./constants.js";
import { midSpreadBps } from "./math/optimizer.js";
import {
  evaluateChained,
  formatCandidate,
  sizeAndEvaluate,
} from "./math/profit.js";
import {
  getMultiple,
  makeConnection,
  makeSendConnection,
  rpcCooldownMs,
  rpcHits429,
  rpcRecentlyLimited,
} from "./rpc.js";
import { quoteBuy, quoteSell } from "./venues/quotes.js";
import {
  bondingCurvePda,
  loadPumpPool,
  parseGlobalFeeRecipients,
  poolFromAccount,
} from "./venues/pumpfun.js";
import { parsePumpSwapPool } from "./venues/pumpswap.js";
import { resolveTokenMeta } from "./venues/sdk.js";
import {
  discoverOverlappingMints,
  isExecutableMarkets,
  marketsForMint,
  type MintMarkets,
} from "./discovery/dexscreener.js";
import { executeSdkAtomic } from "./execution/sdk-execute.js";
import { walletGateLive } from "./execution/safety.js";
import { dlmmExecBlocked, pickBest, scoreOpportunity, usesDlmm } from "./execution/rank.js";
import {
  allStreamOpps,
  analyzeStreamArb,
  liveTickForPool,
  startPumpApiStream,
  streamMarketsForMint,
  streamStats,
  streamTicksForMint,
  type StreamOpp,
} from "./discovery/stream.js";
import { BOT_FILTER, BOT_VERSION } from "./version.js";

interface TrackedMint {
  mint: PublicKey;
  symbol: string;
  markets: MintMarkets;
  token?: TokenMeta;
  pools: PoolRef[];
  lastRefresh: number;
  lastReason?: string;
}

export class ArbEngine {
  readonly connection: Connection;
  readonly sendConn: Connection;
  readonly wallet: Keypair;
  readonly stats: EngineStats = {
    startedAt: Date.now(),
    scans: 0,
    candidates: 0,
    gated: 0,
    simulated: 0,
    simFailed: 0,
    sent: 0,
    landed: 0,
    reverted: 0,
    realizedProfit: 0n,
  };

  private tracked = new Map<string, TrackedMint>();
  private pumpFeeRecipients: PublicKey[] = [];
  private busy = false;
  private stopFlag = false;
  private scanDelay = Math.max(config.scanIntervalMs, 400);
  private cachedLamports = 0n;
  private cachedLamportsAt = 0;
  private bestSeen = {
    symbol: "-",
    route: "-",
    spreadBps: -9999,
    net: 0n,
    reason: "none yet",
  };
  private failCool = new Map<string, number>();
  private mintLock = new Set<string>();
  private tokenResolved = new Set<string>();
  private hotMints: string[] = [];
  private lastNudge = new Map<string, number>();

  private nudgeMint(mint: string) {
    const now = Date.now();
    if ((this.lastNudge.get(mint) ?? 0) + 2_500 > now) return;
    if (!this.tracked.has(mint)) return;
    this.lastNudge.set(mint, now);
    this.hotMints = [mint, ...this.hotMints.filter((m) => m !== mint)].slice(0, 8);
  }

  constructor(wallet: Keypair) {
    this.wallet = wallet;
    this.connection = makeConnection("processed");
    this.sendConn = makeSendConnection();
  }

  async start() {
    const bal = await this.walletLamports();
    tuneForWallet(bal);
    this.warnImpossibleThreshold();
    // Probe getMultiple now so DLMM is OFF before the first CHAM/GTA6 attempt.
    await this.refreshGlobal();
    log.info("engine starting", {
      version: BOT_VERSION,
      filter: BOT_FILTER,
      wallet: this.wallet.publicKey.toBase58(),
      dryRun: config.dryRun,
      armed: executeArmed,
      walletSol: sol(bal),
      minProfit: sol(config.minProfitLamports),
      maxTrade: sol(config.maxSolPerTrade),
      minWallet: sol(config.minWalletSol),
      minExecPool: sol(config.minExecPoolSol),
      streamFeeBps: config.streamFeeBps,
      exec: "official-sdks-only",
      pumpapi: "stream-data-only",
      dlmmExec: dlmmExecBlocked() ? "OFF-403" : "on",
      rpc: rpcLabel(config.rpcUrl),
      scanMs: this.scanDelay,
    });
    await this.bootstrapMints();
    for (const t of this.tracked.values()) applyDexPools(t);
    startPumpApiStream(
      () => new Set([...this.tracked.keys()]),
      (mint) => this.nudgeMint(mint),
      (mint, venues) => {
        void this.ingestStreamMint(mint, venues);
      },
    );
    this.loopDiscover();
    this.loopScan();
    this.loopHeartbeat();
    this.loopPriceRefresh();
    this.loopStreamBoard();
  }

  stop() {
    this.stopFlag = true;
  }

  private warnImpossibleThreshold() {
    if (config.maxSolPerTrade <= 0n) return;
    const needBps = Number(
      (config.minProfitLamports * 10_000n) / config.maxSolPerTrade,
    );
    if (needBps >= 500) {
      log.warn(
        `MIN_PROFIT is ${needBps} bps of MAX_SOL_PER_TRADE. Real arb is 20–150 bps.`,
        {
          minProfit: sol(config.minProfitLamports),
          maxTrade: sol(config.maxSolPerTrade),
          needBps,
        },
      );
    }
  }

  private async refreshGlobal() {
    try {
      const accs = await getMultiple(this.connection, [PUMP_GLOBAL]);
      const acc = accs[0];
      if (acc) this.pumpFeeRecipients = parseGlobalFeeRecipients(acc.data);
      log.info("pump fee recipients", {
        n: this.pumpFeeRecipients.length,
        first: this.pumpFeeRecipients[0]?.toBase58(),
      });
    } catch (e) {
      log.warn("failed to read pump global", String(e));
    }
  }

  private async bootstrapMints() {
    if (config.watchMints.length) {
      for (const m of config.watchMints) await this.addMint(m.toBase58());
    }
    if (config.discover) {
      const found = await discoverOverlappingMints(config.maxMints);
      for (const m of found) await this.ingestMarkets(m);
    }
    this.logWatchSummary();
  }

  private logWatchSummary() {
    log.info(`watching ${this.tracked.size} overlapping pairs`, {
      note: "TAKE-ALL mid>0.5%",
    });
  }

  private loopDiscover() {
    if (!config.discover) return;
    const interval = Math.max(config.discoverIntervalMs, 10_000);
    const tick = async () => {
      if (this.stopFlag) return;
      try {
        const found = await discoverOverlappingMints(config.maxMints);
        for (const m of found) await this.ingestMarkets(m);
      } catch (e) {
        log.warn("discover tick failed", String(e));
      }
      setTimeout(tick, interval);
    };
    setTimeout(tick, interval);
  }

  private loopScan() {
    const tick = async () => {
      if (this.stopFlag) return;
      if (!this.busy) {
        this.busy = true;
        try {
          await this.scanOnce();
          if (rpcRecentlyLimited(8_000)) {
            this.scanDelay = Math.min(6_000, Math.max(1_200, this.scanDelay + 400));
          } else {
            this.scanDelay = Math.max(
              config.scanIntervalMs,
              Math.floor(this.scanDelay * 0.95),
            );
          }
        } catch (e) {
          log.error("scan failed", String(e));
          if (String(e).includes("429")) {
            this.scanDelay = Math.min(8_000, this.scanDelay * 2);
          }
        } finally {
          this.busy = false;
        }
      }
      setTimeout(tick, this.scanDelay + rpcCooldownMs());
    };
    setTimeout(tick, 400);
  }

  private loopHeartbeat() {
    const tick = () => {
      if (this.stopFlag) return;
      const live2 = [...this.tracked.values()].filter((t) => t.pools.length >= 2);
      const live1 = [...this.tracked.values()].filter((t) => t.pools.length === 1);
      const live0 = this.tracked.size - live2.length - live1.length;
      log.info("heartbeat", {
        scans: this.stats.scans,
        rpc429: rpcHits429(),
        scanDelayMs: this.scanDelay,
        mints: this.tracked.size,
        live2pools: live2.length,
        live1pool: live1.length,
        noPool: live0,
        candidates: this.stats.candidates,
        simulated: this.stats.simulated,
        sent: this.stats.sent,
        armed: executeArmed,
        dlmmExec: dlmmExecBlocked() ? "OFF-403" : "on",
        cooled: [...this.failCool.values()].filter((t) => t > Date.now()).length,
        streamHits: allStreamOpps().length,
        stream: streamStats(),
        streamFeeBps: config.streamFeeBps,
        bestSeen:
          this.bestSeen.spreadBps < 0
            ? "none yet"
            : `${this.bestSeen.symbol} ${this.bestSeen.route} ` +
              `spread=${this.bestSeen.spreadBps}bps`,
        note: "TAKE-ALL mid>0.5% · no live-q skip",
      });
      setTimeout(tick, 8_000);
    };
    setTimeout(tick, 8_000);
  }

  /** Same 2s board as the Python scanner — so you see the same tokens. */
  private loopStreamBoard() {
    const tick = () => {
      if (this.stopFlag) return;
      const hits = allStreamOpps();
      if (hits.length) {
        log.info("stream-arb", {
          n: hits.length,
          feeBps: config.streamFeeBps,
          rows: hits.slice(0, 10).map(formatStreamRow),
        });
      }
      setTimeout(tick, 2_000);
    };
    setTimeout(tick, 2_000);
  }

  private async addMint(mintStr: string) {
    if (config.blacklist.has(mintStr)) return;
    const markets = await marketsForMint(mintStr, { requireMeteora: false });
    if (markets) await this.ingestMarkets(markets);
  }

  private async ingestStreamMint(mint: string, venues: string[]) {
    if (config.blacklist.has(mint)) return;
    const hit = analyzeStreamArb(mint);
    const now = Date.now();
    const gap = hit ? 200 : 3_000;
    if ((this.lastNudge.get(`s:${mint}`) ?? 0) + gap > now) return;
    this.lastNudge.set(`s:${mint}`, now);
    if (hit) {
      log.info("stream-hit", {
        mint,
        marginPct: (hit.marginBps / 100).toFixed(2),
        feePct: (config.streamFeeBps / 100).toFixed(2),
        netPct: (hit.netBps / 100).toFixed(2),
        buy: `${hit.minPoolType}:${hit.minPoolId}`,
        sell: `${hit.maxPoolType}:${hit.maxPoolId}`,
      });
    }
    if (this.tracked.has(mint)) {
      const t = this.tracked.get(mint)!;
      const sm = streamMarketsForMint(mint);
      for (const [v, info] of Object.entries(sm)) {
        if (info) t.markets.venues[v as VenueId] = info;
      }
      applyDexPools(t);
      this.nudgeMint(mint);
      return;
    }
    if (this.tracked.size >= config.maxMints) {
      if (!hit) return;
      const victim = [...this.tracked.keys()].find((k) => !analyzeStreamArb(k));
      if (victim) this.tracked.delete(victim);
      else return;
    }
    const sm = streamMarketsForMint(mint);
    if (Object.keys(sm).length < 2 && !hit) return;
    try {
      await this.ingestMarkets(
        {
          mint: new PublicKey(mint),
          symbol: mint.slice(0, 6),
          venues: sm,
        },
        { force: !!hit },
      );
      log.info("stream + mint", { mint, venues, streamNetBps: hit?.netBps });
    } catch {
      /* bad pubkey */
    }
  }

  private async ingestMarkets(m: MintMarkets, opts?: { force?: boolean }) {
    if (!opts?.force && !isExecutableMarkets(m)) return;
    const key = m.mint.toBase58();
    if (config.blacklist.has(key)) return;
    if (this.tracked.size >= config.maxMints && !this.tracked.has(key)) {
      return;
    }
    const existing = this.tracked.get(key);
    if (existing) {
      existing.markets = m;
      existing.symbol = m.symbol;
      applyDexPools(existing);
      return;
    }
    const created: TrackedMint = {
      mint: m.mint,
      symbol: m.symbol,
      markets: m,
      pools: [],
      lastRefresh: 0,
      token: {
        mint: m.mint,
        decimals: 6,
        tokenProgram: TOKEN_PROGRAM_ID,
        hasTransferFee: false,
        symbol: m.symbol,
      },
    };
    applyDexPools(created);
    this.tracked.set(key, created);
    void this.refreshTokenMeta(created);
    log.info(`watch + ${m.symbol}`, {
      mint: key,
      venues: Object.keys(m.venues),
      livePools: created.pools.map((p) => p.venue),
    });
  }

  private async refreshTokenMeta(t: TrackedMint) {
    const key = t.mint.toBase58();
    if (this.tokenResolved.has(key) && t.token) return;
    try {
      t.token = await resolveTokenMeta(this.connection, t.mint, t.symbol);
      this.tokenResolved.add(key);
    } catch (e) {
      log.debug("mint meta fetch failed", { symbol: t.symbol, e: String(e) });
    }
  }

  private loopPriceRefresh() {
    const tick = async () => {
      if (this.stopFlag) return;
      for (const t of this.tracked.values()) {
        try {
          const fresh = await marketsForMint(t.mint.toBase58(), {
            requireMeteora: false,
          });
          if (fresh) {
            t.markets = fresh;
            t.symbol = fresh.symbol;
            applyDexPools(t);
          }
        } catch {
          /* keep last */
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      setTimeout(tick, 8_000);
    };
    setTimeout(tick, 2_500);
  }

  private async walletLamports(): Promise<bigint> {
    const now = Date.now();
    if (now - this.cachedLamportsAt < 2_000 && this.cachedLamports > 0n) {
      return this.cachedLamports;
    }
    try {
      const lamports = BigInt(
        await this.connection.getBalance(this.wallet.publicKey, "processed"),
      );
      this.cachedLamports = lamports;
      this.cachedLamportsAt = now;
      return lamports;
    } catch (e) {
      log.debug("balance read failed", String(e));
      return this.cachedLamports;
    }
  }

  private async scanOnce() {
    this.stats.scans++;
    if (this.tracked.size === 0) return;

    const walletLamports = await this.walletLamports();
    const headroom =
      walletLamports > config.minWalletSol
        ? walletLamports - config.minWalletSol
        : walletLamports / 2n;
    if (headroom < 80_000n && this.stats.scans % 20 === 0) {
      log.warn("wallet headroom tight — still screening, LIVE may be disarmed", {
        sol: sol(walletLamports),
      });
    }

    await this.refreshAllBatched();

    const sizedAll: ArbOpportunity[] = [];
    const streamHits = allStreamOpps();
    for (const hit of streamHits) {
      const host = this.tracked.get(hit.mint);
      if (!host) continue;
      applyDexPools(host);
      const stub = stubFromStream(host, hit);
      if (stub) {
        sizedAll.push(stub);
        this.stats.candidates++;
      }
    }
    for (const host of this.tracked.values()) {
      for (const hit of midHitsFromPools(host)) {
        const stub = stubFromStream(host, hit);
        if (!stub) continue;
        const k = `${stub.mint.toBase58()}:${stub.buy.address.toBase58()}:${stub.sell.address.toBase58()}`;
        if (sizedAll.some((x) => `${x.mint.toBase58()}:${x.buy.address.toBase58()}:${x.sell.address.toBase58()}` === k)) {
          continue;
        }
        sizedAll.push(stub);
        this.stats.candidates++;
      }
    }

    const now = Date.now();
    const cooled = new Set(
      [...this.failCool.entries()].filter(([, t]) => now < t).map(([k]) => k),
    );
    const skipDlmm = dlmmExecBlocked();

    let best: { t: TrackedMint; opp: ArbOpportunity } | null = null;

    for (const t of this.tracked.values()) {
      if (t.token?.hasTransferHook) {
        t.lastReason = "transfer-hook mint skipped";
        continue;
      }
      if (t.token?.hasTransferFee && config.skipTransferFeeMints) {
        t.lastReason = "transfer-fee mint skipped";
        continue;
      }
      if (t.pools.length < 2) {
        t.lastReason =
          t.pools.length === 0
            ? "no live pool on-chain"
            : `only ${t.pools[0]?.venue} live`;
        continue;
      }

      let localBest: ArbOpportunity | null = null;
      let localPeek = { spreadBps: -9999, net: -(1n << 60n), route: "" };

      for (let i = 0; i < t.pools.length; i++) {
        for (let j = 0; j < t.pools.length; j++) {
          if (i === j) continue;
          const buy = t.pools[i]!;
          const sell = t.pools[j]!;
          // Screen anything ≥ 0.05 SOL so lots of signals show up.
          const screenMin = 50_000_000n;
          if (buy.quoteReserve < screenMin || sell.quoteReserve < screenMin) continue;

          const mid = midSpreadBps(buy, sell);
          // Stream mid > 0.5% is a candidate (95% included). Dex-only 80%+ still skip.
          const streamPair =
            !!buy.extra?.fromStream && !!sell.extra?.fromStream;
          if (!streamPair && mid > 8_000) continue;
          const peek = peekEdge(buy, sell, headroom);
          if (peek.net > localPeek.net || mid > localPeek.spreadBps) {
            localPeek = {
              spreadBps: mid,
              net: peek.net,
              route: `${buy.venue}→${sell.venue}`,
            };
          }

          // Only size/execute against pools fat enough to not 6002.
          if (buy.quoteReserve < config.minExecPoolSol || sell.quoteReserve < config.minExecPoolSol) {
            continue;
          }
          // Public RPC cannot fetch DLMM bin arrays (403). Don't even size them
          // — otherwise a fake 20% DLMM mid monopolizes every scan.
          if (skipDlmm && (buy.venue === "meteora-dlmm" || sell.venue === "meteora-dlmm")) {
            continue;
          }

          const sized = sizeAndEvaluate(buy, sell, headroom > 0n ? headroom : 1_000_000n);
          if (!sized || sized.skipReason) {
            // Still hand to live-q — Dex "no sized" / 50% mid is often a lie.
            if (!localBest && buy.quoteReserve >= 50_000_000n && sell.quoteReserve >= 50_000_000n) {
              const probeIn =
                config.maxSolPerTrade < 600_000n ? config.maxSolPerTrade : 600_000n;
              const stub: ArbOpportunity = {
                mint: t.mint,
                symbol: t.symbol,
                buy,
                sell,
                solIn: probeIn > 200_000n ? probeIn : 300_000n,
                tokens: 1n,
                solOut: 0n,
                venueFees: 0n,
                networkFees: 5_000n,
                jitoTip: 0n,
                netProfit: 1n,
                buyQuote: {
                  venue: buy.venue,
                  side: "buy",
                  amountIn: 1n,
                  amountOut: 1n,
                  venueFeeLamports: 0n,
                  priceImpactBps: 0,
                },
                sellQuote: {
                  venue: sell.venue,
                  side: "sell",
                  amountIn: 1n,
                  amountOut: 1n,
                  venueFeeLamports: 0n,
                  priceImpactBps: 0,
                },
                minTokenOut: 1n,
                minSolOut: 1n,
                quotedAt: Date.now(),
                spreadBps: mid,
              };
              if (!localBest) localBest = stub;
              sizedAll.push(stub);
            }
            continue;
          }
          this.stats.candidates++;
          const opp: ArbOpportunity = {
            mint: t.mint,
            symbol: t.symbol,
            buy,
            sell,
            solIn: sized.solIn,
            tokens: sized.tokens,
            solOut: sized.solOut,
            venueFees: sized.costs.pumpFee + sized.costs.meteoraFee,
            networkFees: sized.costs.networkFee + sized.costs.priorityFee,
            jitoTip: sized.costs.jitoTip,
            netProfit: sized.netProfit,
            buyQuote: sized.buyQuote,
            sellQuote: sized.sellQuote,
            minTokenOut: sized.minTokenOut,
            minSolOut: sized.minSolOut,
            quotedAt: sized.quotedAt,
            spreadBps: sized.spreadBps,
          };
          if (!localBest || opp.netProfit > localBest.netProfit) localBest = opp;
          sizedAll.push(opp);
        }
      }

      if (localPeek.route) {
        t.lastReason = localBest
          ? `NET ${sol(localBest.netProfit)}`
          : `best ${localPeek.route} ${localPeek.spreadBps}bps net ${sol(localPeek.net)} (no sized size)`;
        if (localPeek.spreadBps > this.bestSeen.spreadBps) {
          this.bestSeen = {
            symbol: t.symbol,
            route: localPeek.route,
            spreadBps: localPeek.spreadBps,
            net: localPeek.net,
            reason: t.lastReason,
          };
        }
      } else {
        t.lastReason = "pools below MIN_POOL_SOL";
      }

      if (localBest && (!best || localBest.netProfit > best.opp.netProfit)) {
        best = { t, opp: localBest };
      }
    }

    const picked = pickBest(sizedAll, cooled);
    if (picked) {
      const host = this.tracked.get(picked.mint.toBase58());
      if (host) best = { t: host, opp: picked };
    } else if (best && cooled.has(best.t.mint.toBase58())) {
      best = null;
    }

    if (config.scanOnly) return;

    const queue = sizedAll
      .filter((o) => o.fromStream)
      .sort((a, b) => scoreSignal(b) - scoreSignal(a));
    if (!queue.length) {
      if (this.stats.scans % 8 === 1) {
        log.info("no mid>0.5% this pass", {
          watching: this.tracked.size,
          streamHits: streamHits.length,
        });
      }
      return;
    }
    log.info("TAKE", {
      n: queue.length,
      top: queue.slice(0, 6).map(
        (o) =>
          `${o.symbol} +${((o.spreadBps ?? 0) / 100).toFixed(2)}% ` +
          `${o.buy.venue}→${o.sell.venue}`,
      ),
    });
    const maxTry = rpcRecentlyLimited(8_000) ? 2 : 5;
    for (const o of queue.slice(0, maxTry)) {
      if (cooled.has(o.mint.toBase58())) continue;
      const host = this.tracked.get(o.mint.toBase58());
      if (!host) continue;
      const landed = await this.execute(host, o, walletLamports);
      if (landed) break;
    }
  }

  private async refreshAllBatched() {
    for (const t of this.tracked.values()) applyDexPools(t);
  }

  private async execute(
    t: TrackedMint,
    opp: ArbOpportunity,
    walletLamports: bigint,
  ): Promise<boolean> {
    this.stats.simulated++;
    const mintKey = t.mint.toBase58();
    if (this.mintLock.has(mintKey)) return false;
    this.mintLock.add(mintKey);

    if (!opp.fromStream) {
      const fresh = evaluateChained(opp.buy, opp.sell, opp.solIn);
      if (!fresh.skipReason && !fresh.suspicious && fresh.solIn > 0n) {
        opp.solIn = fresh.solIn;
        opp.tokens = fresh.tokens;
        opp.solOut = fresh.solOut;
        opp.netProfit = fresh.netProfit;
        opp.minTokenOut = fresh.minTokenOut;
        opp.minSolOut = fresh.minSolOut;
        opp.quotedAt = fresh.quotedAt;
        opp.jitoTip = fresh.costs.jitoTip;
        log.info(formatCandidate(fresh, t.symbol));
      }
    }

    const tokenProg = t.token?.tokenProgram ?? TOKEN_PROGRAM_ID;
    const gate0 = await walletGateLive({
      connection: this.connection,
      wallet: this.wallet.publicKey,
      mint: t.mint,
      tokenProgram: tokenProg,
      walletLamports,
      solIn: opp.solIn,
    });
    if (!gate0.ok && gate0.maxTrade >= 200_000n) {
      opp.solIn = gate0.maxTrade;
    }
    const gate = await walletGateLive({
      connection: this.connection,
      wallet: this.wallet.publicKey,
      mint: t.mint,
      tokenProgram: tokenProg,
      walletLamports,
      solIn: opp.solIn,
    });
    if (!gate.ok) {
      log.warn("skip: wallet cannot fund this trade", { reason: gate.reason });
      this.stats.gated++;
      this.failCool.set(mintKey, Date.now() + 60_000);
      this.mintLock.delete(mintKey);
      return false;
    }

    log.info(
      `SDK-BUILD ${t.symbol}  ${opp.buy.venue} → ${opp.sell.venue}  ` +
        `in ${sol(opp.solIn)}  screen-net ${sol(opp.netProfit)}  pools=${t.pools.length}`,
    );

    try {
      await this.refreshTokenMeta(t);
      const r = await executeSdkAtomic({
        connection: this.connection,
        sendConn: this.sendConn,
        signer: this.wallet,
        token: t.token ?? {
          mint: t.mint,
          decimals: 6,
          tokenProgram: TOKEN_PROGRAM_ID,
          hasTransferFee: false,
          symbol: t.symbol,
        },
        opp,
        walletLamports,
        pools: t.pools,
      });
      if (r.ok) {
        this.stats.sent++;
        this.stats.landed++;
        if (r.realizedNet !== undefined) this.stats.realizedProfit += r.realizedNet;
        log.profit(
          `${opp.fromStream ? "SENT-PY" : "SENT-SDK"} ${t.symbol} ${opp.buy.venue}→${opp.sell.venue} ` +
            `${sol(opp.solIn)} SOL  ${r.signature}` +
            (r.realizedNet !== undefined ? `  REALIZED ${sol(r.realizedNet)}` : ""),
        );
        this.failCool.set(mintKey, Date.now() + 15_000);
        this.mintLock.delete(mintKey);
        return true;
      }
      log.warn("atomic sdk arb not landed", { reason: r.reason });
      this.stats.gated++;
      if (r.reason?.includes("sim fail")) this.stats.simFailed++;
      const cool =
        r.reason?.includes("INSUFFICIENT") || r.reason?.includes("thin")
          ? 180_000
          : r.reason?.includes("429") || r.reason?.includes("Too Many")
            ? 4_000
            : r.reason?.includes("raydium")
              ? 20_000
              : r.reason?.includes("dlmm-needs") || r.reason?.includes("SUSPICIOUS")
                ? 120_000
                : r.reason?.includes("6002") ||
                    r.reason?.includes("6004") ||
                    r.reason?.includes("red live")
                  ? 12_000
                  : r.reason?.includes("sdk quote")
                    ? 60_000
                    : r.reason?.includes("compile")
                      ? 15_000
                      : 30_000;
      this.failCool.set(mintKey, Date.now() + cool);
    } catch (e) {
      log.warn("sdk execute threw", String(e));
      this.stats.gated++;
      this.failCool.set(mintKey, Date.now() + 60_000);
    }
    this.mintLock.delete(mintKey);
    return false;
  }
}

function applyDexPools(t: TrackedMint) {
  const pools: PoolRef[] = t.pools.filter(
    (p) => p.extra && (p.extra.parsed || p.extra.curve),
  );
  for (const venue of Object.keys(t.markets.venues) as VenueId[]) {
    const info = t.markets.venues[venue];
    if (!info) continue;
    if (info.liquidityQuote > 0 && info.liquidityQuote < 0.05) continue;
    const live = liveTickForPool(info.pairAddress.toBase58());
    const liqSol =
      live && live.quoteInPool > 0
        ? live.quoteInPool
        : info.liquidityQuote > 0
          ? info.liquidityQuote
          : 0.5;
    const quoteReserve = BigInt(Math.max(1, Math.floor(liqSol * 1e9)));
    const price = live && live.price > 0 ? live.price : info.priceNative;
    let baseReserve = 1_000_000_000_000n;
    if (price > 0 && Number.isFinite(price)) {
      const priceLamports = price * 1e9;
      if (priceLamports > 0) {
        const whole = Number(quoteReserve) / priceLamports;
        const decimals = t.token?.decimals ?? 6;
        baseReserve = BigInt(Math.max(1, Math.floor(whole * 10 ** decimals)));
      }
    }
    const address =
      venue === "pumpfun" ? bondingCurvePda(t.mint) : info.pairAddress;
    pools.push({
      venue,
      address,
      mint: t.mint,
      quoteMint: WSOL_MINT,
      quoteReserve,
      baseReserve,
      feeBps: venue === "pumpfun" ? 125 : venue.startsWith("meteora") ? 25 : 30,
      extra: {
        fromDex: true,
        priceNative: price,
        volumeH1: info.volumeH1 ?? 0,
        liveTs: live?.ts,
      },
    });
  }
  // Every stream poolId (Python keeps all). Thin liq is OK — live-q decides.
  for (const tick of streamTicksForMint(t.mint.toBase58())) {
    if (!tick.venue || !(tick.price > 0)) continue;
    try {
      const address =
        tick.venue === "pumpfun" ? bondingCurvePda(t.mint) : new PublicKey(tick.poolId);
      const liqSol =
        tick.quoteInPool > 0
          ? tick.quoteInPool
          : tick.tokensInPool > 0
            ? tick.price * tick.tokensInPool
            : 0.05;
      const quoteReserve = BigInt(Math.max(1, Math.floor(liqSol * 1e9)));
      let baseReserve = 1_000_000_000_000n;
      const priceLamports = tick.price * 1e9;
      if (priceLamports > 0) {
        const whole = Number(quoteReserve) / priceLamports;
        const decimals = t.token?.decimals ?? 6;
        baseReserve = BigInt(Math.max(1, Math.floor(whole * 10 ** decimals)));
      }
      pools.push({
        venue: tick.venue,
        address,
        mint: t.mint,
        quoteMint: WSOL_MINT,
        quoteReserve,
        baseReserve,
        feeBps:
          tick.venue === "pumpfun" ? 125 : tick.venue.startsWith("meteora") ? 25 : 30,
        extra: {
          fromStream: true,
          priceNative: tick.price,
          volumeH1: 0,
          liveTs: tick.ts,
          pool: tick.pool,
        },
      });
    } catch {
      /* bad poolId */
    }
  }
  t.pools = dedupePools(pools);
}

function peekEdge(
  buy: PoolRef,
  sell: PoolRef,
  headroom: bigint,
): { spreadBps: number; net: bigint } {
  const mid = midSpreadBps(buy, sell);
  if (mid > -9999) {
    const probe = minBig(config.maxSolPerTrade, minBig(headroom, 5_000_000n));
    const fee = buy.feeBps + sell.feeBps + config.feeSafetyBps;
    const netBps = mid - fee;
    const net = (probe * BigInt(netBps)) / 10_000n;
    return { spreadBps: mid, net };
  }
  const probe = minBig(config.maxSolPerTrade, minBig(headroom, 50_000_000n));
  if (probe < 20_000n) return { spreadBps: 0, net: 0n };
  const bq = quoteBuy(probe, buy);
  if (bq.amountOut <= 0n) return { spreadBps: 0, net: -(1n << 40n) };
  const sq = quoteSell(bq.amountOut, sell);
  const net = sq.amountOut - probe;
  return { spreadBps: Number((net * 10_000n) / probe), net };
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function formatStreamRow(o: StreamOpp): string {
  return (
    `${o.mint.slice(0, 6)} +${(o.marginBps / 100).toFixed(2)}% ` +
    `net +${(o.netBps / 100).toFixed(2)}% ` +
    `AL ${o.minPoolType} SAT ${o.maxPoolType}`
  );
}

/** Prefer 0.5–20% non-DLMM. 200× Dex lies go last (Chibi 24140%). */
function scoreSignal(o: ArbOpportunity): number {
  const mid = o.spreadBps ?? 0;
  let s = 0;
  if (mid > 50 && mid <= 2_000) s += 8_000 + mid;
  else if (mid <= 4_000) s += 2_000 + mid;
  else if (mid <= 8_000) s += 200;
  else s -= 8_000;
  const dlmm = o.buy.venue === "meteora-dlmm" || o.sell.venue === "meteora-dlmm";
  if (dlmm) s -= 3_000;
  const damm =
    o.buy.venue.includes("damm") || o.sell.venue.includes("damm");
  const ps = o.buy.venue === "pumpswap" || o.sell.venue === "pumpswap";
  if (damm && ps) s += 1_500;
  if (o.buy.venue === "raydium" || o.sell.venue === "raydium") s += 400;
  return s;
}

function midHitsFromPools(t: TrackedMint): StreamOpp[] {
  const priced = t.pools.filter((p) => Number(p.extra?.priceNative) > 0);
  if (priced.length < 2) return [];
  const out: StreamOpp[] = [];
  for (let i = 0; i < priced.length; i++) {
    for (let j = 0; j < priced.length; j++) {
      if (i === j) continue;
      const buy = priced[i]!;
      const sell = priced[j]!;
      if (buy.address.equals(sell.address)) continue;
      const lo = Number(buy.extra.priceNative);
      const hi = Number(sell.extra.priceNative);
      if (!(lo > 0) || hi <= lo) continue;
      const marginBps = ((hi - lo) / lo) * 10_000;
      if (!Number.isFinite(marginBps) || marginBps <= config.streamFeeBps) continue;
      out.push({
        mint: t.mint.toBase58(),
        quoteMint: WSOL_MINT.toBase58(),
        marginBps,
        netBps: marginBps - config.streamFeeBps,
        minPrice: lo,
        minPoolId: buy.address.toBase58(),
        minPoolType: buy.venue,
        minVenue: buy.venue,
        maxPrice: hi,
        maxPoolId: sell.address.toBase58(),
        maxPoolType: sell.venue,
        maxVenue: sell.venue,
        pools: [],
      });
    }
  }
  return out;
}

function stubFromStream(t: TrackedMint, hit: StreamOpp): ArbOpportunity | null {
  const buy = t.pools.find((p) => p.address.toBase58() === hit.minPoolId);
  const sell = t.pools.find((p) => p.address.toBase58() === hit.maxPoolId);
  if (!buy || !sell) return null;
  const probeIn = config.maxSolPerTrade < 600_000n ? config.maxSolPerTrade : 600_000n;
  return {
    mint: t.mint,
    symbol: t.symbol,
    buy,
    sell,
    solIn: probeIn > 200_000n ? probeIn : 300_000n,
    tokens: 1n,
    solOut: 0n,
    venueFees: 0n,
    networkFees: 5_000n,
    jitoTip: 0n,
    netProfit: 1n,
    buyQuote: {
      venue: buy.venue,
      side: "buy",
      amountIn: 1n,
      amountOut: 1n,
      venueFeeLamports: 0n,
      priceImpactBps: 0,
    },
    sellQuote: {
      venue: sell.venue,
      side: "sell",
      amountIn: 1n,
      amountOut: 1n,
      venueFeeLamports: 0n,
      priceImpactBps: 0,
    },
    minTokenOut: 1n,
    minSolOut: 1n,
    quotedAt: Date.now(),
    spreadBps: Math.round(hit.marginBps),
    fromStream: true,
  };
}

function rpcLabel(url: string): string {
  const u = url.toLowerCase();
  if (u.includes("helius")) return "helius";
  if (u.includes("triton")) return "triton";
  if (u.includes("quicknode")) return "quicknode";
  if (u.includes("api.mainnet-beta") || u.includes("api.devnet")) return "public";
  return "custom";
}

function dedupePools(pools: PoolRef[]): PoolRef[] {
  const m = new Map<string, PoolRef>();
  for (const p of pools) {
    const k = `${p.venue}:${p.address.toBase58()}`;
    const prev = m.get(k);
    const better =
      !prev ||
      !!p.extra?.parsed ||
      !!p.extra?.curve ||
      (!prev.extra?.parsed && p.quoteReserve > prev.quoteReserve);
    if (better) m.set(k, p);
  }
  return [...m.values()];
}
