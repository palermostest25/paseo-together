# Changelog

## 0.1.0 — unreleased pre-release
- Gateway: scrypt login, server-side sessions, CSRF, origin/host validation, rate limiting, audit log, SQLite ACL with migrations.
- Spaces (personal/shared), invite/remove with immediate stream revocation, forced password change for admin-created users.
- Per-space unmodified Paseo daemons via worker; allow-listed env; relay/listen locked via env overrides.
- GitHub per-user connect/disconnect via isolated `gh` config (control channel authenticated by HMAC).
- Root provisioner with strict validation; systemd units; install/backup/rollback scripts; CI + release workflow.
