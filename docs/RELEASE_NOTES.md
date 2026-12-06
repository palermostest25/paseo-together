## Paseo Together v0.2.0

Supported Paseo: **0.19.2** (pinned; other versions untested).

**Fixes the "Welcome to Paseo / Connect your computer" screen after sign-in** and ships the Paseo-styled portal, full administrator management (two or more admins) and the `paseo-together` ops command.
**Verified:** gateway auth/ACL/sessions/CSRF/rate limiting, share/unshare with live-stream revocation, real-daemon routing, the stock Paseo UI in real Chromium (signs in and connects with no manual setup), portal UI in jsdom and real Chromium screenshots (desktop, phone, light, dark). 58 automated tests + 1 optional browser test.
**Not verified:** OS-level isolation under the root installer, reboot/upgrade/rollback on a real host, real GitHub login/push, the real iOS/Android/desktop app binaries and app.paseo.sh. See `docs/test-report.md`.

Install/upgrade: see `docs/deployment.md`; verify `SHA256SUMS`. Rollback: `scripts/rollback.sh <previous-version>`.
Known limitations: spaces (whole daemons) are the sharing unit; no viewer role; no team-credential broker; no MFA.

