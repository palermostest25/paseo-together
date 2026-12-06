# Changelog

## 0.1.1
- **Native apps / app.paseo.sh support**: per-user, per-space, revocable app passwords (Apps & devices in the portal), accepted as the Paseo client password via bearer header or `paseo.bearer.*` subprotocol; CORS for bearer callers; daemon-style `hello.rejected`/4401 for missing or wrong credentials; unauthenticated `/api/health` probe.
- Docs: direct access via a second Cloudflare Tunnel hostname (no SSH tunnel); fixed first-admin command.

## 0.1.0 — unreleased pre-release
- Gateway: scrypt login, server-side sessions, CSRF, origin/host validation, rate limiting, audit log, SQLite ACL with migrations.
- Spaces (personal/shared), invite/remove with immediate stream revocation, forced password change for admin-created users.
- Per-space unmodified Paseo daemons via worker; allow-listed env; relay/listen locked via env overrides.
- GitHub per-user connect/disconnect via isolated `gh` config (control channel authenticated by HMAC).
- Root provisioner with strict validation; systemd units; install/backup/rollback scripts; CI + release workflow.
