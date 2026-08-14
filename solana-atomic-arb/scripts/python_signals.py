"""
PumpAPI stream scanner — same logic the bot uses (0.5% fee).
Data only. Does not trade.
  pip install websockets orjson
  python scripts/python_signals.py
"""
import asyncio
import time
from collections import defaultdict

try:
    import orjson as json
except ImportError:
    import json

import websockets

WSOL_MINT = "So11111111111111111111111111111111111111111"
MIN_PROFIT_MARGIN_PCT = 0.5
POOL_TIMEOUT_SECONDS = 45

token_pools = defaultdict(dict)
active_arbitrage_opportunities = {}


def clean_stale_pools():
    current_time = time.time()
    for mint in list(token_pools.keys()):
        pools = token_pools[mint]
        for pool_id in list(pools.keys()):
            if current_time - pools[pool_id]["updated_at"] > POOL_TIMEOUT_SECONDS:
                del pools[pool_id]
        if not pools:
            del token_pools[mint]
            if mint in active_arbitrage_opportunities:
                del active_arbitrage_opportunities[mint]


def analyze_arbitrage(mint):
    pools = token_pools.get(mint, {})
    if len(pools) < 2:
        return None

    by_quote = defaultdict(list)
    for p_id, p_info in pools.items():
        if p_info.get("price") and p_info["price"] > 0:
            by_quote[p_info["quoteMint"]].append((p_id, p_info))

    best_opportunity = None
    highest_margin = 0

    for quote, pool_list in by_quote.items():
        if len(pool_list) < 2:
            continue
        sorted_pools = sorted(pool_list, key=lambda x: x[1]["price"])
        min_pool_id, min_pool_info = sorted_pools[0]
        max_pool_id, max_pool_info = sorted_pools[-1]
        min_price = min_pool_info["price"]
        max_price = max_pool_info["price"]
        if min_price <= 0:
            continue
        profit_margin = ((max_price - min_price) / min_price) * 100
        if profit_margin > highest_margin and profit_margin >= MIN_PROFIT_MARGIN_PCT:
            highest_margin = profit_margin
            pool_breakdown = [
                {
                    "pool_id": p[0],
                    "price": p[1]["price"],
                    "pool_type": p[1]["pool"],
                }
                for p in sorted_pools
            ]
            best_opportunity = {
                "mint": mint,
                "quote_mint": quote,
                "margin_pct": profit_margin,
                "min_price": min_price,
                "min_pool_id": min_pool_id,
                "min_pool_type": min_pool_info["pool"],
                "max_price": max_price,
                "max_pool_id": max_pool_id,
                "max_pool_type": max_pool_info["pool"],
                "pools_sorted": pool_breakdown,
            }
    return best_opportunity


async def display_opportunities_loop():
    while True:
        await asyncio.sleep(2)
        clean_stale_pools()
        if not active_arbitrage_opportunities:
            continue
        sorted_opps = sorted(
            active_arbitrage_opportunities.values(),
            key=lambda x: x["margin_pct"],
            reverse=True,
        )
        print("\n" + "═" * 85)
        print(f"🚀 CANLI ARBİTRAJ FIRSATLARI ({len(sorted_opps)} Token Bulundu) 🚀")
        print("═" * 85)
        for opp in sorted_opps[:10]:
            quote_symbol = "SOL" if opp["quote_mint"] == WSOL_MINT else "USDC"
            print(f"📌 Mint Address : {opp['mint']}")
            print(f"💥 Kar Marjı    : %{opp['margin_pct']:.2f}")
            print(
                f"🟢 En Düşük (AL): {opp['min_price']:.10f} {quote_symbol} -> [{opp['min_pool_type']}] (Havuz: {opp['min_pool_id']})"
            )
            print(
                f"🔴 En Yüksek(SAT): {opp['max_price']:.10f} {quote_symbol} -> [{opp['max_pool_type']}] (Havuz: {opp['max_pool_id']})"
            )
            print("📊 Havuz Fiyat Sıralaması (Düşükten Yükseğe):")
            for idx, p in enumerate(opp["pools_sorted"], 1):
                print(
                    f"   {idx}. {p['price']:.10f} {quote_symbol} | [{p['pool_type']}] | Pool: {p['pool_id']}"
                )
            print("─" * 85)


async def pumpapi_data_stream():
    uri = "wss://stream.pumpapi.io/"
    while True:
        try:
            print("🌐 PumpAPI WebSocket servisine bağlanılıyor...")
            async with websockets.connect(
                uri, ping_interval=20, ping_timeout=20
            ) as websocket:
                print("✅ Bağlantı başarılı! Veri akışı dinleniyor...")
                async for message in websocket:
                    try:
                        event = json.loads(message)
                        mint = event.get("mint")
                        pool_id = event.get("poolId")
                        price = event.get("price")
                        quote_mint = event.get("quoteMint", WSOL_MINT)
                        pool_type = event.get("pool", "unknown")
                        if mint and pool_id and price is not None:
                            token_pools[mint][pool_id] = {
                                "price": float(price),
                                "pool": pool_type,
                                "quoteMint": quote_mint,
                                "updated_at": time.time(),
                            }
                            opp = analyze_arbitrage(mint)
                            if opp:
                                active_arbitrage_opportunities[mint] = opp
                            elif mint in active_arbitrage_opportunities:
                                del active_arbitrage_opportunities[mint]
                    except Exception:
                        continue
        except (websockets.ConnectionClosed, Exception) as e:
            print(f"⚠️ Bağlantı koptu ({e}). 3 saniye sonra tekrar bağlanılıyor...")
            await asyncio.sleep(3)


async def main():
    await asyncio.gather(pumpapi_data_stream(), display_opportunities_loop())


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nProgram durduruldu.")
