#!/usr/bin/env bash
# Local dev server for e2e/screenshots: builds the site, applies local D1 migrations,
# starts wrangler dev on :8790 with tiny TTLs enabled for the expiring/expired states.
set -euo pipefail
cd "$(dirname "$0")/.."
node site/build.mjs >/dev/null
npx wrangler d1 migrations apply mailvault-temp-db --local --config wrangler.dev.jsonc >/dev/null
exec npx wrangler dev --config wrangler.dev.jsonc --port 8790 --ip 127.0.0.1 --var TTL_OPTIONS:5,100,600,3600 --show-interactive-dev-session=false
