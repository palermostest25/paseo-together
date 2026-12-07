# Changelog

## 0.5.0
- **Team mode** (`sudo paseo-together team on`): everyone signs in to *your existing Paseo* (its projects, chats and Claude/Codex/GitHub logins), and each account only sees the projects shared with it. Share or unshare from the green "P" tab inside Paseo; the other person's sidebar updates live. New projects belong to whoever made them; existing ones to the first administrator. Works in the browser and with app passwords on phone/desktop. This prevents accidents, it is not a security boundary.
- **One-command upgrade:** `sudo paseo-together upgrade`, or `upgrade.sh` from the release.
- **Fix:** upgrades now restart running private environments; before, they kept running old code (so, for example, shared logins added in 0.3 never reached environments created on 0.2 or earlier).

## 0.4.0
- **In-app space switcher.** The green "P" tab inside the Paseo UI now opens a panel: see where you are (private or shared), switch with one click, or **Share with someone…** (creates a shared space, adds them, and switches you into it). No trip through the portal.
- **OpenAI API keys as shared logins** (Admin → Shared logins → OpenAI API key, or `paseo-together add-login openai-key <name> <file>`): delivered to every environment as Codex's API-key login. A Codex login a person made themselves is never overwritten or removed. (A ChatGPT-subscription Codex login still cannot be shared: it uses rotating tokens.)
- Database migration 4 (keeps all existing shared logins and grants).
- Fix: the portal's "← Back to Paseo" link (0.3.3) remains for the portal pages.

## 0.3.3
- Portal (including Admin) now has a "← Back to Paseo" link in the sidebar and top bar that returns to your open space.

## 0.3.2
- Fix: `add-login` now reads the token file as root and pipes it in, so it works for files in a home directory (the service user cannot read those).

## 0.3.1
- **`sudo paseo-together add-login claude <name> <token-file>`** (also `api-key`): shares a Claude token with everyone straight from the host, no admin-portal sign-in needed. The file is read once, the secret goes to the private vault, and the running gateway is told to deliver it immediately (SIGHUP re-sync). The secret is never printed, logged or put in the database.
- Gateway re-syncs shared logins on SIGHUP.

## 0.3.0
- **Shared Claude logins:** Admin → Shared logins. Add a Claude subscription token (`claude setup-token`) or an Anthropic API key once, choose *Everyone* (including people added later) or specific people, and it is delivered into each person's private environment automatically, no per-user login. Live add/revoke/rotate/remove with no restarts; delivery status per login; people see what they have under Account. Secrets are write-only (0600 vault, never in the UI, API, DB, logs or audit). Verified end-to-end with the real worker and the real `claude` binary.
- **Fix:** the browser-storage clean-up now keeps personal preferences (theme, setup progress, shortcuts) and clears only the host list and caches, so you are not sent through Paseo's setup again at every sign-in.
- Docs: how to share a project (shared spaces) and the shared-logins guide; backups include the vault; threat model updated.

## 0.2.0
- **Fix (blocker for browser use):** the stock Paseo web UI showed "Welcome to Paseo: Connect your computer" after sign-in because the daemon told the browser to connect to its private loopback address. The gateway now rewrites that hint to the address the browser used (https only for the configured public hostname). Verified with the real UI in a real Chromium; an optional E2E test guards it.
- **Portal redesign** in Paseo's own visual language (its dark/light tokens, green accent, sidebar on desktop, tab bar on phones), consistent dialogs/toasts instead of browser prompts, sign-in at the site root, themed Apps / GitHub / Account / Admin screens. No inline styles (the page CSP forbids them; the old portal's were being ignored).
- **Administration:** promote/demote administrators with a last-active-admin guard, per-user status (last seen, temporary password, disabled), sign-out-everywhere, activity log with usernames, suggested strong temporary passwords with a one-time hand-over card.
- **Operations:** `paseo-together` command (`doctor`, `create-admin`, `set-role`, `reset-password`, `enable`, `config set`, `backup`, `logs`); `PT_TRUSTED_PROXIES` so a tunnel on another machine keeps real client IPs for rate limits and logs.
- Privacy: the portal clears the Paseo UI's browser storage on sign-in, sign-out and when switching spaces, so a shared browser never shows the previous user's cache and each space gets its own identity (found in a real browser: the stored host kept the first daemon's identity after switching).
- Edge tab ("P") replaces the corner button inside the Paseo UI; installer always restarts the gateway.
- Tests: 58 automated (+1 optional real-browser).

## 0.1.2
- **Fix (blocker):** gateway and provisioner exited silently when started through the `/opt/paseo-together/current` symlink (path-equality "is main" check). Both now compare real paths; regression tests launch them via a symlink.
- Sign-in page is served at `/` for signed-out browsers (no redirect to `/_pt/`); after sign-in you land in your Paseo UI; a small link in the Paseo UI returns to the portal.
- Gateway unit can bind port 80 (`CAP_NET_BIND_SERVICE` only); documented layout: gateway on 80, original Paseo on 18080.
- Installer: upgrade restarts the gateway and processes pending backend requests; port-18080 preflight only on fresh installs; corrected first-admin hint.

## 0.1.1
- **Native apps / app.paseo.sh support**: per-user, per-space, revocable app passwords (Apps & devices in the portal), accepted as the Paseo client password via bearer header or `paseo.bearer.*` subprotocol; CORS for bearer callers; daemon-style `hello.rejected`/4401 for missing or wrong credentials; unauthenticated `/api/health` probe.
- Docs: direct access via a second Cloudflare Tunnel hostname (no SSH tunnel); fixed first-admin command.

## 0.1.0 — unreleased pre-release
- Gateway: scrypt login, server-side sessions, CSRF, origin/host validation, rate limiting, audit log, SQLite ACL with migrations.
- Spaces (personal/shared), invite/remove with immediate stream revocation, forced password change for admin-created users.
- Per-space unmodified Paseo daemons via worker; allow-listed env; relay/listen locked via env overrides.
- GitHub per-user connect/disconnect via isolated `gh` config (control channel authenticated by HMAC).
- Root provisioner with strict validation; systemd units; install/backup/rollback scripts; CI + release workflow.
