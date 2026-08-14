# Solana Atomic Arb

Pump.fun (bonding curve) · PumpSwap · Meteora DLMM / DAMM v2

**Tek işlem. Atomik. Fee’ler kârı yerse transaction revert olur, anapara gitmez.**

---

## Bu bot ne yapar?

Aynı coin üç yerde birden listelenmiş olabilir:

| Venue | Ne zaman |
|---|---|
| **Pump.fun** | Bonding curve bitmeden |
| **PumpSwap** | Mezun olduktan sonra resmi AMM |
| **Meteora** | DLMM veya DAMM v2 havuzu (ayrı likidite) |

Bot sürekli fiyat okur. Bir yerde ucuz, diğerinde pahalıysa:

1. **Düşük yerden alır**
2. **Yüksek yerden satar**
3. İkisini **tek bir Solana transaction** içine koyar

İkinci bacak (satış) `min_out` ile kilitlidir:

```
min_out >= sol_in + MIN_PROFIT_LAMPORTS
```

Satış o tabanı veremezse **bütün transaction revert** olur. Alım da geri alınır. Cüzdanda coin, WSOL artığı, açık pozisyon kalmaz. Kaybedebileceğin tek şey birkaç bin lamport’luk priority fee’dir.

İstersen `programs/profit-guard` programını deploy edip son instruction olarak on-chain bakiye assert’i de ekleyebilirsin. O da tutmazsa yine her şey geri alınır.

## Fee’ler kârı nasıl yemez?

Her fırsat **net** olarak hesaplanır. Net ≤ 0 ise tx **hiç kurulmaz**.

Hesaba katılan her kalem:

- Venue fee (Pump protocol + creator, PumpSwap LP/protocol/creator, Meteora bin/pool fee)
- Üstüne `FEE_SAFETY_BPS` emniyet payı (varsayılan +15 bps, yani fee’leri **bilerek yüksek** sayarız)
- Base signature fee (5000 lamports)
- Priority fee — beklenen brüt spread’in en fazla `%PRIORITY_FEE_PROFIT_BPS / 100` kadarı, ayrıca `MAX_PRIORITY_MICROLAMPORTS` tavanı
- Jito tip — varsayılan **kapalı**. Küçük arb’ı yer. Sadece `net > JITO_MIN_PROFIT_FOR_TIP` ise aç
- ATA kirası — token ATA ve WSOL ATA aynı tx içinde kapatılır, kira geri gelir

Sonra:

1. Off-chain optimizer boyut seçer (ternary search)
2. Transaction kurulur
3. `simulateTransaction` — simülasyon fail ise **gönderilmez**
4. CU limit simülasyondaki gerçek birime göre küçültülür (priority fee daha da düşer)
5. On-chain `min_out` (+ opsiyonel profit-guard) ekonomik kilidi vurur

Bu yüzden “ufak kâr bile fee’den erimesin” şartı yazılımda zorunlu: **eşik geçilmezse zincire bir şey gitmez.**

## Kurulum

```bash
# Node 20+
cd solana-atomic-arb
cp .env.example .env
# .env içine RPC_URL ve PRIVATE_KEY (veya KEYPAIR_PATH) yaz
npm install
```

`.env` zorunlu alanlar:

```
RPC_URL=https://<paid-rpc>          # public RPC ile arb kaçırılır
PRIVATE_KEY=<base58-secret>         # veya KEYPAIR_PATH=~/.config/solana/id.json
DRY_RUN=true                        # ilk günler böyle kalsın
MIN_PROFIT_LAMPORTS=50000           # 0.00005 SOL net taban
MAX_SOL_PER_TRADE=0.2
```

## Çalıştırma

```bash
# Güvenli: sadece tara, simüle et, ASLA gönderme
npm start

# Sadece fırsat taraması (tx bile kurulmaz)
npm run scan

# CANLI — gerçek para. Emin olmadan çalıştırma.
npm run live
```

veya:

```bash
chmod +x BASLAT.sh
./BASLAT.sh
```

İlk çalıştırmada bot DexScreener + Meteora API’den **iki+ venue’de birden** duran coin’leri bulur. Belirli mint’ler için:

```
WATCH_MINTS=Mint111...,Mint222...
DISCOVER=false
```

## Atomik transaction iskeleti

```
[0] ComputeBudget.setComputeUnitLimit     # simülasyon sonrası sıkı
[1] ComputeBudget.setComputeUnitPrice     # kârın küçük bir kesri, tavanlı
[2] createAtaIdempotent (token)           # yoksa
[3] createAtaIdempotent (WSOL) + wrap     # PumpSwap / Meteora alımında
[4] BUY   ucuz venue
[5] SELL  pahalı venue   ← min_out = sol_in + min_profit
[6] close WSOL ATA        # kira + kalan WSOL geri
[7] close token ATA       # bu tx'te açıldıysa ve bakiye 0 ise
[8] profit-guard (opsiyonel, deploy ettiysen)
[9] Jito tip (opsiyonel, sadece iri kârda)
```

Hepsi **tek VersionedTransaction**. Bir instruction fail → hepsi geri.

## Profit-guard programını deploy etmek (opsiyonel)

Satış `min_out` zaten ekonomik kilit. Program ekstra bir assert:

```bash
# Solana CLI + sbf toolchain gerekir
cd programs/profit-guard
cargo build-sbf
solana program deploy target/deploy/profit_guard.so
```

Çıkan program id’yi `.env`’e yaz:

```
PROFIT_GUARD_PROGRAM_ID=<deployed-id>
```

Bot her atomik tx’in sonuna `wallet.lamports >= start - fees + min_profit` assert’i ekler.

## Test

```bash
npm test
```

Offline: CPMM invariant + optimizer’ın yanlış fiyatlanmış iki havuzda kârlı boyut bulduğu.

## Mimari

```
src/
  index.ts                 giriş, banner, sinyal
  engine.ts                keşif + tarama + execute döngüsü
  config.ts                .env
  math/                    bonding-curve, CPMM, chained NET
  venues/
    sdk.ts                 resmi Pump + PumpSwap SDK sarmalayıcı
    pumpfun.ts / pumpswap.ts / meteora.ts
  discovery/dexscreener.ts 2+ venue keşfi (discovery-s:)
  execution/
    sdk-execute.ts         atomik SDK tx + sim + send + settlement
    simulate.ts / sender.ts / gates.ts
programs/profit-guard/     opsiyonel Rust programı
```

## 2026-08-13-m05 — ne değişti?

- **Stream fee %0.5.** PumpAPI fiyat tahtası Python ile aynı: `(max−min)/min > 0.5%` ise aday (`stream-arb` / `stream-hit`).
- Bütün `poolId` tutulur (venue başına tek havuz değil).
- Gönderim hâlâ resmi SDK live NET>0. Mid %1–%95 tek başına gitmez (GTA6).
- `SLIPPAGE_BPS=50`. Banner: `version 2026-08-13-m05`.

## 2026-08-13-fee — ne değişti?

- **Fee kadar eksi gidebilir.** `ALLOW_FEE_LOSS_LAMPORTS=40000` (0.00004 SOL). BABYSHIB −0.000008 gibi toz gider. App −0.00006 (%10) gitmez.
- Sim hâlâ zorunlu. Live quote fail gitmez.
- Banner: `version 2026-08-13-fee`. Log: `SEND-FEE-LOSS`.

## 2026-08-13-all — ne değişti?

- **Bütün venue çiftleri.** 3 havuz = 6 yön (PS↔DLMM↔DAMM). İnce DLMM bin fail etmez, diğer çifti dener.
- **Karlı taraf live-q.** Dex bir yönü yeşil gösterir; zincir her yönü ölçer, yeşil olanı yollar. Hepsi eksiysa yine gitmez.
- Banner: `version 2026-08-13-all`. Log: `live-q all { rows, best }`.

## 2026-08-13-rev — ne değişti?

- **İki yön live-q.** Dex çoğu zaman ters. `live-q pick { fwd, rev }` — yeşil olan gider.
- **Ufak yeşil kâr gider.** `live NET > 0` yeterli. `live NET ≤ 0` zarar, gönderilmez.
- **DAMM wrap.** `maxSolIn` artık solIn (GTA6 19 SOL bug'ı kapandı).
- Banner: `version 2026-08-13-rev`.

## 2026-08-13-hls — ne değişti?

- **429 ≠ blocked.** Helius 429 artık DLMM'i kapatmıyor. Sadece 403 / `Request blocked` / `-32602` `getMultiple`'ı düşürür.
- **DLMM live-q.** `quoteLiveBuy/Sell` resmi `swapQuote` kullanır (BOB/CALLOOOR artık `unsupported` değil).
- **Dex execute kapısı yok.** Karışık refresh + CPMM App'i `red NET`, GTA6'yı `SUSPICIOUS -5312bps` yapıyordu. Gönderim boyutu sadece resmi SDK quote.
- **RPC sırası.** Connection read'leri tek kuyruk + 429 retry. PumpSwap global/vault tek round-trip. DLMM instance 2.5s cache.
- Banner: `version 2026-08-13-hls`. Log: `live-q { route, in, out, net }`.

## 2026-08-13-qte — ne değişti?

- **Live SDK quote.** PumpSwap `buyQuoteInput` / `sellBaseInput`, DAMM `getQuote`. Dex token sayısı ile exact-out 6004 (maxQuote 607899 < 611415) ve DAMM 6002 üretiyordu.
- **Alım exact-in** `solIn`. Satış = resmi quote tabanı. Dex ekranına geri düşülmez.
- **RPC probe** start’ta `getMultiple` — DLMM ilk CHAM denemesinden önce OFF.
- Banner: `version 2026-08-13-qte`.

## 2026-08-13-t22 — ne değişti?

- **Token-2022 mint owner.** App (`49nkLr…`) gibi mint’ler `TokenzQd…` programında. Eski kod her zaman `TOKEN_PROGRAM_ID` ile ATA açıyordu → sim `InstructionError[2, IncorrectProgramId]`. Artık `getAccountInfo(mint)` ile gerçek program okunuyor; ATA + DAMM `tokenAFlag` ona göre.
- Metadata-only Token-2022 **transfer-fee sanılmaz** (eski `data.length > 82` heuristic App’i atıyordu).
- Sim fail log’unda ix izi: `0:cu 1:cu 2:ata 3:ata …`.
- Banner: `version 2026-08-13-t22`. Eski `pkt` / `fit` / `go` görürsen yanlış `src/`.

## 2026-08-13-sdk — ne değişti?

- **Al + sat resmi SDK ile.** `@pump-fun/pump-sdk`, `@pump-fun/pump-swap-sdk`, `@meteora-ag/dlmm`, `@meteora-ag/cp-amm-sdk`. pumpapi artık varsayılan kapalı (DLMM’de 6036 bitmap hatası veriyordu).
- **Her venue çifti.** Pump.fun ↔ PumpSwap ↔ Meteora DLMM ↔ DAMM v2. Aynı raw token miktarı buy out = sell in (K-HOME modeli).
- **Tek atomik tx.** SDK buy ix + SDK sell ix aynı VersionedTransaction içinde. Simülasyon geçmezse gönderilmez. NET ≤ 0 ise gönderilmez.
- **Fee tabanı.** CU simülasyondan sıkılır, priority 1 µLamport’tan başlar, Jito kapalı. ATA aynı tx’te kapanır.
- **Keşif:** `discovery-s:` — 2+ venue, ≥0.2 SOL, mid < %25. Eski `discovery-o` / `discovery-n` / `discovery:` görürsen yanlış `src/` açmışsın.

## Önemli gerçekler (okumadan live’a geçme)

1. **Public RPC ile çalışmaz.** `api.mainnet-beta.solana.com` 429 basar; bot havuz okuyamaz, fırsat göremez. Helius / Triton / QuickNode şart.
2. **DexScreener `pumpfun + pumpswap` yalanı.** Bir coin ya bonding curve’dedir ya mezun olup PumpSwap’tedir. İkisi birden neredeyse hiç olmaz. Gerçek yüzey: **PumpSwap ↔ Meteora**.
3. **MIN_PROFIT / MAX_TRADE oranı.** `0.0005` min + `0.001` tavan = %50 spread şartı. Gerçek executable arb fee sonrası %0.3–1.5. Önerilen: `MIN_PROFIT_LAMPORTS=20000`, `MAX_SOL_PER_TRADE=0.05`.
4. **Bu bir para makinesi değil.** Solana arb, kolokasyon + Geyser gRPC + özel sender ile yarışılan bir alandır. Ev interneti + public RPC ile çoğu fırsat sen simüle ederken kapanır.
2. **DRY_RUN=true bırak**, önce log’lara bak. Simülasyonların kaçının geçtiğini gör.
3. **Honeypot / transfer-fee Token-2022** mint’leri `SKIP_TRANSFER_FEE_MINTS=true` ile atılır. Yine de blacklist kullan.
4. **Private key’i kimseyle paylaşma.** `.env` git’e girmez.
5. **Likidite ince** havuzlarda price impact fee’den büyük olur; `MIN_POOL_SOL` ve `MAX_POOL_FRACTION` bunu keser.
6. **Jito’yu küçük arb için açma.** Tip, 0.00005 SOL’luk kenarı tek başına yer.
7. Pump / PumpSwap hesap layout’ları zaman zaman güncellenir (cashback, mayhem, volume accumulator). Simülasyon fail olursa log’daki son satırlara bak; venue builder’lar buna göre uyarlanabilir.
8. Meteora DLMM bin array’leri tx’i şişirebilir. Büyük DLMM swap’lerde Address Lookup Table gerekebilir; SDK çoğu durumda halleder.

## Kira kurtarma

Toz (dust) yüzünden kapanmayan ATA’lar için:

```bash
npm run close-atas
```

## Lisans / sorumluluk

MIT. Kendi paran, kendi riskin. Bu yazılım “olduğu gibi”. Anahtarın, RPC’n, parametrelerin, zincir durumu senin sorumluluğunda. Kayıp, kaçırılan fırsat, reverted tx, honeypot — hiçbiri için garanti yok.
