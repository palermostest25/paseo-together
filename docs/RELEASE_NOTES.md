## Paseo Together v0.5.0

**Team mode:** one shared Paseo (your existing one, with its logins), and each account sees only the projects shared with it. Install and switch on:
`curl -fsSL https://github.com/palermostest25/paseo-together/releases/latest/download/upgrade.sh | sudo bash -s -- --team`
Verified against Paseo 0.19.2 with real daemons, Paseo's client library and the stock web UI in Chromium. Not verified: the systemd units added by `team on` (they need root), native app binaries.
Also: upgrades now restart private environments so they run the new code.

## Paseo Together v0.4.0

In-app space switcher (the "P" tab) with one-click "Share with someone…"; OpenAI API keys as shared logins for Codex; migration 4. Earlier notes follow.

## Paseo Together v0.3.3

Portal: "← Back to Paseo" link on every portal page (including Admin). Also adds `sudo paseo-together add-login claude <name> <token-file>` to share a Claude token with everyone from the host. Everything below is v0.3.0 content that still applies.

## Paseo Together v0.3.0

Supported Paseo: **0.19.2** (pinned; other versions untested).

**New: shared Claude logins** (Admin → Shared logins): give everyone, or chosen people, a Claude login without anyone signing in themselves. Also: the Paseo-styled portal, two-admin management, `paseo-together` ops command, and the stock Paseo UI connecting automatically after sign-in.
**Verified:** gateway auth/ACL/sessions/CSRF/rate limiting, share/unshare with live-stream revocation, real-daemon routing, the stock Paseo UI in real Chromium (signs in and connects with no manual setup), portal UI in jsdom and real Chromium screenshots (desktop, phone, light, dark). 65 automated tests + 1 optional browser test.
**Not verified:** a real shared Claude token (only token-shaped fake tokens were used: the real `claude` binary was shown to pick them up and attempt them), OS-level isolation under the root installer, reboot/upgrade/rollback on a real host, real GitHub login/push, the real iOS/Android/desktop app binaries and app.paseo.sh. See `docs/test-report.md`.

Install/upgrade: see `docs/deployment.md`; verify `SHA256SUMS`. Rollback: `scripts/rollback.sh <previous-version>`.
Known limitations: spaces (whole daemons) are the sharing unit; no viewer role; no team-credential broker; no MFA.

