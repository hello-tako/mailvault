#!/bin/sh
# certbot deploy hook: copy the renewed certificate where the unprivileged gateway can read it,
# then SIGHUP the service (new connections use the new certificate; open ones keep theirs).
set -eu
LIVE="/etc/letsencrypt/live/imap.tungjp.store"
[ -n "${RENEWED_LINEAGE:-}" ] && LIVE="$RENEWED_LINEAGE"
install -d -m 0750 -o root -g mvgw /etc/mail-gateway/tls
install -m 0640 -o root -g mvgw "$LIVE/fullchain.pem" /etc/mail-gateway/tls/fullchain.pem
install -m 0640 -o root -g mvgw "$LIVE/privkey.pem" /etc/mail-gateway/tls/privkey.pem
systemctl reload mail-gateway.service 2>/dev/null || systemctl restart mail-gateway.service || true
