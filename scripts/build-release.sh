#!/usr/bin/env bash
# Build a release tarball + SHA256SUMS from a clean checkout. Contains no secrets and no dev dependencies.
set -euo pipefail
cd "$(dirname "$0")/.."
VER="$(node -p "require('./package.json').version")"
npm ci --silent
npm run build --silent
rm -rf build && mkdir -p build/package/gateway build/package/worker
cp -r gateway/dist gateway/portal gateway/package.json build/package/gateway/
cp -r worker/dist worker/package.json build/package/worker/
cp -r deploy scripts docs README.md LICENSE CHANGELOG.md build/package/
echo "$VER" > build/package/VERSION
# production dependencies only (ws, bcryptjs); lifecycle scripts disabled
(cd build/package/gateway && npm install --omit=dev --ignore-scripts --no-package-lock --silent)
(cd build/package/worker && npm install --omit=dev --ignore-scripts --no-package-lock --silent)
tar --sort=name --mtime='2026-01-01' --owner=0 --group=0 --numeric-owner -czf "build/paseo-together-$VER.tgz" -C build package
(cd build && sha256sum "paseo-together-$VER.tgz" > SHA256SUMS)
cp scripts/upgrade.sh build/upgrade.sh
echo "built build/paseo-together-$VER.tgz"; cat build/SHA256SUMS
