#!/usr/bin/env bash
# Consistent backup of gateway DB (SQLite online backup) + registry. Backend homes are backed up by Proxmox/vzdump of the
# whole container (they contain credentials: keep backups encrypted and access-controlled). Run as root.
set -euo pipefail
OUT="${1:-/var/backups/paseo-together}"; STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
install -d -m 0700 "$OUT"
set -a; . /etc/paseo-together/gateway.env; set +a
sudo -u pt-gateway env PT_DB="$PT_DB" node /opt/paseo-together/current/gateway/dist/cli.js backup "$OUT/gateway-$STAMP.db"
cp -a /var/lib/paseo-together/registry/backends.json "$OUT/registry-$STAMP.json"
chmod 0600 "$OUT"/*-"$STAMP".*
echo "backup written to $OUT (gateway-$STAMP.db, registry-$STAMP.json)"
