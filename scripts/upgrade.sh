#!/usr/bin/env bash
# Install or upgrade Paseo Together from the GitHub release, verifying the checksum.
#   curl -fsSL https://github.com/palermostest25/paseo-together/releases/latest/download/upgrade.sh | sudo bash -s -- --team
#   sudo paseo-together upgrade [version]
set -euo pipefail
REPO=palermostest25/paseo-together
VER="" TEAM=0
for a in "$@"; do case "$a" in --team) TEAM=1;; [0-9]*) VER="$a";; *) echo "usage: upgrade.sh [version] [--team]" >&2; exit 2;; esac; done
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ -n "$VER" ] || VER="$(curl -fsSLo /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" | sed 's#.*/tag/v##')"
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "could not find the latest version" >&2; exit 1; }
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT; cd "$T"
curl -fsSLO "https://github.com/$REPO/releases/download/v$VER/paseo-together-$VER.tgz"
curl -fsSLO "https://github.com/$REPO/releases/download/v$VER/SHA256SUMS"
sha256sum -c SHA256SUMS
tar -xzOf "paseo-together-$VER.tgz" package/scripts/install.sh > install.sh
bash install.sh --tarball "paseo-together-$VER.tgz" --sha256 "$(cut -d' ' -f1 SHA256SUMS)"
[ "$TEAM" = 0 ] || paseo-together team on
