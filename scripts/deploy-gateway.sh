#!/usr/bin/env bash
# Build apps/mail-gateway and install it on the gateway VPS over SSH.
#
#   scripts/deploy-gateway.sh                 build + upload + install (keeps /etc/mail-gateway/gateway.env)
#   scripts/deploy-gateway.sh --rollback      point "current" at the previous release and restart
#   scripts/deploy-gateway.sh --status        print the health JSON and service status
#
# Env: GW_SSH_HOST (default root@103.199.19.144), GW_SSH_KEY, GW_SSH_KNOWN_HOSTS.
# This script never deploys the Cloudflare Worker.
set -euo pipefail

HOST="${GW_SSH_HOST:-root@103.199.19.144}"
KEY="${GW_SSH_KEY:-$HOME/.ssh/greencloud_gw}"
KNOWN="${GW_SSH_KNOWN_HOSTS:-$HOME/.ssh/known_hosts}"
SSH=(ssh -i "$KEY" -o UserKnownHostsFile="$KNOWN" -o BatchMode=yes -o ConnectTimeout=15 "$HOST")
SCP=(scp -i "$KEY" -o UserKnownHostsFile="$KNOWN" -o BatchMode=yes -o ConnectTimeout=15)
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/apps/mail-gateway"

case "${1:-}" in
  --status)
    "${SSH[@]}" 'systemctl --no-pager --lines=0 status mail-gateway; echo; curl -fsS http://127.0.0.1:8025/health; echo'
    exit 0
    ;;
  --rollback)
    "${SSH[@]}" 'set -e; cur=$(readlink -f /opt/mail-gateway/current); prev=$(ls -1dt /opt/mail-gateway/releases/* | grep -vx "$cur" | head -1);
      [ -n "$prev" ] || { echo "no previous release"; exit 1; }
      ln -sfn "$prev" /opt/mail-gateway/current.new && mv -Tf /opt/mail-gateway/current.new /opt/mail-gateway/current
      systemctl restart mail-gateway && echo "rolled back to $prev"'
    exit 0
    ;;
esac

STAMP="$(date -u +%Y%m%d%H%M%S)-$(git -C "$ROOT" rev-parse --short HEAD)"
echo "==> build $STAMP"
( cd "$APP" && npm ci --no-audit --no-fund --loglevel=error && npm run build && npm test )
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/$STAMP"
cp -r "$APP/dist" "$APP/deploy" "$APP/package.json" "$APP/package-lock.json" "$APP/README.md" "$TMP/$STAMP/"
rm -rf "$TMP/$STAMP/dist/test"
echo "$STAMP" > "$TMP/$STAMP/RELEASE"
tar -C "$TMP" -czf "$TMP/release.tgz" "$STAMP"

echo "==> upload to $HOST"
"${SCP[@]}" "$TMP/release.tgz" "$HOST:/tmp/mail-gateway-$STAMP.tgz"
"${SSH[@]}" "set -e; mkdir -p /opt/mail-gateway/releases; tar -C /opt/mail-gateway/releases -xzf /tmp/mail-gateway-$STAMP.tgz; rm -f /tmp/mail-gateway-$STAMP.tgz;
  bash /opt/mail-gateway/releases/$STAMP/deploy/install.sh /opt/mail-gateway/releases/$STAMP"
echo "==> deployed $STAMP"
