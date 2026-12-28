#!/usr/bin/env bash
# Fails if a SPA bundle carries the temp-card e2e config (loopback temp API / dev Turnstile token).
# That build is only for apps/temp/e2e; shipping it broke the landing Tempmail card (2026-12-28).
set -euo pipefail
DIST="${1:-apps/web/dist}"
[ -d "$DIST/assets" ] || { echo "check-web-dist: $DIST/assets missing" >&2; exit 1; }
if grep -rlE '(127\.0\.0\.1|localhost):87[0-9]{2}' "$DIST/assets" --include='*.js'; then
  echo "check-web-dist: bundle above points at a loopback dev server (temp e2e build?) — refusing" >&2
  exit 1
fi
if ! grep -rqF 'mailvault-temp.netungnguyen.workers.dev' "$DIST/assets"; then
  echo "check-web-dist: live temp API origin not found in bundle — refusing" >&2
  exit 1
fi
echo "check-web-dist: ok ($DIST)"
