#!/usr/bin/env bash
# Install or upgrade the MailVault gateway on the VPS. Run as root from the unpacked release:
#
#   sudo ./deploy/install.sh /opt/mail-gateway/releases/<stamp>
#
# Idempotent. Never touches the Worker. Keeps the last 5 releases for rollback.
set -euo pipefail

RELEASE_DIR="${1:?usage: install.sh <release dir>}"
LE_EMAIL="${LE_EMAIL:-tungbipdz@gmail.com}"
HOSTS="${GW_CERT_HOSTS:-imap.tungjp.store smtp.tungjp.store}"
BASE=/opt/mail-gateway
ETC=/etc/mail-gateway
DEPLOY="$RELEASE_DIR/deploy"

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
command -v node >/dev/null || { echo "node 22 is required" >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { echo "node >= 22 required" >&2; exit 1; }

echo "==> user and directories"
id mvgw >/dev/null 2>&1 || useradd --system --home-dir "$BASE" --no-create-home --shell /usr/sbin/nologin mvgw
install -d -m 0755 -o root -g root "$BASE" "$BASE/releases"
install -d -m 0750 -o root -g mvgw "$ETC" "$ETC/tls"

echo "==> dependencies (production only)"
cd "$RELEASE_DIR"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
chown -R root:root "$RELEASE_DIR"
chmod -R go-w "$RELEASE_DIR"

echo "==> configuration"
if [ ! -f "$ETC/gateway.env" ]; then
  install -m 0640 -o root -g mvgw "$DEPLOY/gateway.env.example" "$ETC/gateway.env"
  echo "    created $ETC/gateway.env (GW_MODE=disabled) — edit it to go live"
fi
chown root:mvgw "$ETC/gateway.env"; chmod 0640 "$ETC/gateway.env"

echo "==> systemd, fail2ban, certbot hook"
install -m 0644 "$DEPLOY/systemd/mail-gateway.service" /etc/systemd/system/mail-gateway.service
if [ -d /etc/fail2ban ]; then
  install -m 0644 "$DEPLOY/fail2ban/filter.d/mail-gateway.conf" /etc/fail2ban/filter.d/mail-gateway.conf
  install -m 0644 "$DEPLOY/fail2ban/jail.d/mail-gateway.local" /etc/fail2ban/jail.d/mail-gateway.local
fi
command -v certbot >/dev/null || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq certbot >/dev/null; }
install -d /etc/letsencrypt/renewal-hooks/deploy
install -m 0755 "$DEPLOY/certbot/deploy-hook.sh" /etc/letsencrypt/renewal-hooks/deploy/mail-gateway.sh

echo "==> TLS certificate"
first_host="${HOSTS%% *}"
if [ ! -f "/etc/letsencrypt/live/$first_host/fullchain.pem" ]; then
  my_ip="$(curl -4fsS --max-time 5 https://api.ipify.org || true)"
  ok=1
  for h in $HOSTS; do
    resolved="$(getent ahostsv4 "$h" | awk 'NR==1{print $1}')"
    if [ -z "$my_ip" ] || [ "$resolved" != "$my_ip" ]; then
      echo "    $h resolves to '${resolved:-nothing}', this host is '${my_ip:-unknown}' — skipping issuance"
      ok=0
    fi
  done
  if [ "$ok" = 1 ]; then
    args=(); for h in $HOSTS; do args+=(-d "$h"); done
    # The gateway may hold :443 for its status page; certbot's standalone HTTP-01 only needs :80.
    certbot certonly --standalone --preferred-challenges http --non-interactive --agree-tos \
      -m "$LE_EMAIL" --cert-name "$first_host" "${args[@]}"
  fi
fi
if [ -f "/etc/letsencrypt/live/$first_host/fullchain.pem" ]; then
  RENEWED_LINEAGE="/etc/letsencrypt/live/$first_host" /etc/letsencrypt/renewal-hooks/deploy/mail-gateway.sh || true
fi

echo "==> switch release"
ln -sfn "$RELEASE_DIR" "$BASE/current.new"
mv -Tf "$BASE/current.new" "$BASE/current"
systemctl daemon-reload
systemctl enable mail-gateway.service >/dev/null
systemctl restart mail-gateway.service
[ -d /etc/fail2ban ] && systemctl reload fail2ban 2>/dev/null || systemctl restart fail2ban 2>/dev/null || true

echo "==> prune old releases (keep 5)"
ls -1dt "$BASE"/releases/* 2>/dev/null | tail -n +6 | while read -r old; do
  [ "$(readlink -f "$BASE/current")" = "$(readlink -f "$old")" ] || rm -rf "$old"
done

echo "==> health"
for _ in $(seq 1 20); do
  if curl -fsS --max-time 2 http://127.0.0.1:8025/health >/tmp/mvgw-health.json 2>/dev/null; then break; fi
  sleep 1
done
cat /tmp/mvgw-health.json 2>/dev/null || { echo "health endpoint did not answer"; journalctl -u mail-gateway -n 50 --no-pager; exit 1; }
echo
echo "installed: $(readlink -f "$BASE/current")"
