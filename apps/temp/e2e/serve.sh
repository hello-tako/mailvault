#!/usr/bin/env bash
# Temp API for e2e/screenshots: applies local D1 migrations, starts wrangler dev on
# $TEMP_PORT (default 8790) with tiny TTLs and a pool like production's (cskh.dev + one more).
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${TEMP_PORT:-8790}"
npx wrangler d1 migrations apply mailvault-temp-db --local --config wrangler.dev.jsonc >/dev/null
exec npx wrangler dev --config wrangler.dev.jsonc --port "$PORT" --ip 127.0.0.1 --var POOL_DOMAINS:cskh.dev,mailpop.test --var TTL_OPTIONS:5,100,600,3600 --show-interactive-dev-session=false
