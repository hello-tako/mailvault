#!/usr/bin/env bash
# The MailVault landing (main worker serving apps/web/dist) for the card e2e, on $WEB_PORT.
# apps/web/dist must be built with VITE_TEMP_API=http://127.0.0.1:$TEMP_PORT VITE_TEMP_SITEKEY=
# (see the CI step "Temp — landing card e2e").
set -euo pipefail
cd "$(dirname "$0")/../../worker"
PORT="${WEB_PORT:-8791}"
npx wrangler d1 migrations apply mail-vault-db --local --config wrangler.dev.jsonc >/dev/null
npx wrangler d1 execute mail-vault-db --local --config wrangler.dev.jsonc --file ./scripts/seed.sql >/dev/null
exec npx wrangler dev --config wrangler.dev.jsonc --port "$PORT" --ip 127.0.0.1 --show-interactive-dev-session=false
