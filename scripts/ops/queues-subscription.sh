#!/usr/bin/env bash
# Point one zone's Email Sending delivery events at the mail-delivery-events queue.
# An account-level resource, created once per sending zone — a deploy neither creates
# nor repairs it (see DEPLOYMENT.md, "The delivery-event subscription").
#
# Usage: CF_API_TOKEN=… CF_ACCOUNT_ID=… ./queues-subscription.sh <zone-id> <domain>
set -euo pipefail

: "${CF_API_TOKEN:?set CF_API_TOKEN to an API token with Queues + Email Sending edit}"
: "${CF_ACCOUNT_ID:?set CF_ACCOUNT_ID}"
ZONE_ID="${1:?usage: queues-subscription.sh <zone-id> <domain>}"
DOMAIN="${2:?usage: queues-subscription.sh <zone-id> <domain>}"
QUEUE="mail-delivery-events"

export CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-$CF_API_TOKEN}"
export CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-$CF_ACCOUNT_ID}"

# `queues subscription create` fails with "already exists" when the zone is subscribed —
# which is the success case for an idempotent script, so it is checked rather than fatal.
EXISTING="$(npx --yes wrangler@4.160.0 queues subscription list "$QUEUE" --per-page 100 --json)"
if printf '%s\n' "$EXISTING" | grep -Fq "\"$ZONE_ID\"" && printf '%s\n' "$EXISTING" | grep -Fiq "\"$DOMAIN\""; then
  echo "zone $ZONE_ID ($DOMAIN) already subscribed"
  exit 0
fi

npx --yes wrangler@4.160.0 queues subscription create "$QUEUE" \
  --source email.sending \
  --zone-id "$ZONE_ID" \
  --domain "$DOMAIN" \
  --events message.delivered,message.deferred,message.bounced,message.failed,message.rejected,message.complained

echo "subscribed zone $ZONE_ID ($DOMAIN) to $QUEUE"
