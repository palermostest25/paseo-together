#!/usr/bin/env bash
# Copies the shared Paseo's local credential (it changes every time Paseo restarts) to where the gateway can read it.
# Run by paseo-together-team.service. Reads AS THE PASEO USER so a planted symlink cannot make root copy other files.
set -euo pipefail
. /etc/paseo-together/team.conf   # TEAM_USER, TEAM_HOME (written by `paseo-together team on`)
OUT=/var/lib/paseo-together/team/local-credential
install -d -m 0750 -o root -g pt-gateway /var/lib/paseo-together/team
for _ in $(seq 1 40); do
  if VAL="$(runuser -u "$TEAM_USER" -- cat "$TEAM_HOME/local-credential" 2>/dev/null)" && [ -n "$VAL" ]; then
    TMP="$(mktemp /var/lib/paseo-together/team/.cred.XXXXXX)"
    printf '%s\n' "$VAL" > "$TMP"; chown root:pt-gateway "$TMP"; chmod 0640 "$TMP"; mv -f "$TMP" "$OUT"
    exit 0
  fi
  sleep 0.5
done
echo "no local credential at $TEAM_HOME/local-credential (is Paseo running?)" >&2
exit 1
