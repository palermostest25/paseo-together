#!/usr/bin/env bash
# Roll back to a previously installed release (code only). If a DB migration ran, ALSO restore the pre-upgrade DB backup.
#   sudo ./rollback.sh 0.1.0 [/var/backups/paseo-together/gateway-<stamp>.db]
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
VER="${1:?version}"; DB="${2:-}"
[ -d "/opt/paseo-together/releases/$VER" ] || { echo "release $VER not installed" >&2; exit 1; }
systemctl stop paseo-together-gateway
if [ -n "$DB" ]; then
  [ -f "$DB" ] || { echo "no such backup $DB" >&2; exit 1; }
  set -a; . /etc/paseo-together/gateway.env; set +a
  cp -a "$PT_DB" "$PT_DB.pre-rollback"; install -o pt-gateway -g pt-gateway -m 0600 "$DB" "$PT_DB"; rm -f "$PT_DB-wal" "$PT_DB-shm"
fi
ln -sfn "/opt/paseo-together/releases/$VER" /opt/paseo-together/current.new && mv -T /opt/paseo-together/current.new /opt/paseo-together/current
systemctl start paseo-together-gateway
systemctl restart 'paseo-together-backend@*' 2>/dev/null || true
echo "rolled back to $VER"
