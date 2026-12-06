#!/usr/bin/env bash
# Paseo Together installer (root). Readable on purpose: review before running.
#   sudo ./install.sh --tarball paseo-together-0.1.0.tgz --sha256 <hex> [--dry-run]
# It NEVER touches the existing paseo.service, port 80, or any existing Paseo state.
set -euo pipefail

TARBALL=""; SHA=""; DRY=0; PREFIX=/opt/paseo-together
while [ $# -gt 0 ]; do case "$1" in
  --tarball) TARBALL="$2"; shift 2;; --sha256) SHA="$2"; shift 2;; --dry-run) DRY=1; shift;;
  *) echo "unknown arg: $1" >&2; exit 2;; esac; done

say(){ echo "[install] $*"; }
do_(){ if [ "$DRY" = 1 ]; then echo "  (dry-run) $*"; else "$@"; fi; }
fail(){ echo "[install] ERROR: $*" >&2; exit 1; }

[ -n "$TARBALL" ] && [ -f "$TARBALL" ] || fail "--tarball <file> required"
[ -n "$SHA" ] || fail "--sha256 <hex> required (from the release's SHA256SUMS)"
[ "$(id -u)" = 0 ] || [ "$DRY" = 1 ] || fail "run as root (or use --dry-run)"

say "preflight"
command -v node >/dev/null || fail "node not found"
node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' || fail "Node >= 22 required"
command -v systemctl >/dev/null || fail "systemd required"
command -v useradd >/dev/null || fail "useradd required"
[ -x /usr/bin/paseo ] || fail "/usr/bin/paseo not found (install @getpaseo/cli first)"
PV="$(/usr/bin/paseo --version)"; say "paseo version: $PV (tested: 0.19.2)"
case "$PV" in 0.19.*) ;; *) say "WARNING: untested Paseo version $PV";; esac
[ -f /etc/paseo-together/gateway.env ] || { ss -ltn 2>/dev/null | grep -q ":18080 " && fail "port 18080 already in use (fresh install stages the gateway there)"; true; }

say "verifying checksum"
GOT="$(sha256sum "$TARBALL" | cut -d' ' -f1)"
[ "$GOT" = "$SHA" ] || fail "checksum mismatch (expected $SHA, got $GOT)"

VER="$(tar -xzOf "$TARBALL" package/VERSION)"
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$ ]] || fail "bad version in tarball"
DEST="$PREFIX/releases/$VER"
say "installing $VER to $DEST (previous: $(readlink -f "$PREFIX/current" 2>/dev/null || echo none))"

if [ "$DRY" = 1 ]; then say "dry-run: would create users/dirs, install units, enable (not start on port 80). No changes made."; exit 0; fi

getent group pt-gateway >/dev/null || groupadd --system pt-gateway
id pt-gateway >/dev/null 2>&1 || useradd --system --gid pt-gateway --home-dir /var/lib/paseo-together/gateway --no-create-home --shell /usr/sbin/nologin pt-gateway

install -d -m 0755 "$PREFIX/releases" /etc/paseo-together /etc/paseo-together/backends
install -d -m 0755 /var/lib/paseo-together /var/lib/paseo-together/registry /var/lib/paseo-together/backends
install -d -m 0751 /var/lib/paseo-together/secrets
install -d -o pt-gateway -g pt-gateway -m 0700 /var/lib/paseo-together/gateway
install -d -o pt-gateway -g pt-gateway -m 0770 /var/lib/paseo-together/provision-queue
install -d -m 0755 "$DEST"
tar -xzf "$TARBALL" -C "$DEST" --strip-components=1
chown -R root:root "$DEST"
[ -f /etc/paseo-together/gateway.env ] || { install -m 0640 -o root -g pt-gateway "$DEST/deploy/gateway.env.example" /etc/paseo-together/gateway.env; say "wrote /etc/paseo-together/gateway.env - EDIT PT_PUBLIC_URL / PT_ALLOWED_HOSTS"; }

# atomic switch of the 'current' symlink (rollback = point it back; see rollback.sh)
ln -sfn "$DEST" "$PREFIX/current.new" && mv -T "$PREFIX/current.new" "$PREFIX/current"

for u in paseo-together-gateway.service paseo-together-backend@.service paseo-together-provision.service paseo-together-provision.path; do
  install -m 0644 "$DEST/deploy/$u" "/etc/systemd/system/$u"; done
systemctl daemon-reload
systemctl enable --now paseo-together-provision.path
systemctl enable paseo-together-gateway.service
systemctl restart paseo-together-gateway.service || true      # (re)start: also revives a gateway that had exited under an older release
systemctl start paseo-together-provision.service || true      # create any backends requested while nothing was listening
say "installed. Next:"
cat <<'MSG'
  1. Create the first administrator (prompts for a password, no default):
     sudo -u pt-gateway bash -c 'set -a; . /etc/paseo-together/gateway.env; set +a; exec node --disable-warning=ExperimentalWarning /opt/paseo-together/current/gateway/dist/cli.js create-admin <your-username>'
  2. sudo systemctl start paseo-together-gateway
  3. Check: curl -sS http://127.0.0.1:18080/_pt/readyz   (wait ~2s after starting; the existing Paseo on port 80 is untouched)
  4. Reach it from your phone/apps: see docs/deployment.md section 4 (second Cloudflare Tunnel hostname).
MSG
