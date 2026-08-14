#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [[ ! -f .env ]]; then
  echo ">> .env yok. .env.example kopyalanıyor — PRIVATE_KEY / RPC_URL doldur."
  cp .env.example .env
  echo ">> Şimdi .env dosyasını düzenle, sonra tekrar çalıştır."
  exit 1
fi

if [[ ! -d node_modules ]]; then
  echo ">> npm install..."
  npm install
fi

echo ">> DRY RUN başlıyor (işlem gönderilmez). Canlı için: npm run live"
exec npx tsx src/index.ts "$@"
