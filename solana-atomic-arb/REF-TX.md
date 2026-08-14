# Referans tx modeli (K-HOME)

https://solscan.io/tx/iGLmRvtrS7jQBXUhsAi1heam7oyrUUcNJpXm95GiZkgLv6yRokM5y9e76wTDT4q6dp2TKaTeQHCBNNQWY6Z12oQ

```
7.277732304 WSOL  --PumpSwap-->  810,228.093767 K-HOME
810,228.093767 K-HOME  --Meteora DLMM-->  7.445067364 WSOL
+ proto 0.001815802 + affiliate 0.054474045 + buyback 0.001815801
+ Jito 0.01264875
gross swap = 0.167335060
after pump extras = 0.109229412
NET ≈ 0.09658 SOL
```

Aynı raw token miktarı buy out = sell in.
Jito bir cost, profit değil.
Settlement: pre/post native + WSOL, quote değil.

2026-08-13-sdk: buy+sell resmi SDK ile aynı atomik tx içinde kurulur
(Pump.fun / PumpSwap / Meteora DLMM+DAMM v2). Simülasyon + min_out kilit.
