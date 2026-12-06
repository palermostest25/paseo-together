## Paseo Together v0.1.2 (pre-release)

Supported Paseo: **0.19.2** (pinned; other versions untested).

**Verified:** gateway auth/ACL/sessions/CSRF/rate limiting, share/unshare with live-stream revocation, real-daemon routing, control channel, portal JS (jsdom). 44 automated tests.
**Not verified:** OS-level isolation under the root installer, reboot/upgrade/rollback, real GitHub login/push, browser/mobile E2E. See `docs/test-report.md`.

Install: see `docs/deployment.md`. Verify `SHA256SUMS` before installing. Rollback: `scripts/rollback.sh <previous-version>`.
**v0.1.2 fixes a blocker in v0.1.0/v0.1.1: the gateway and provisioner did nothing when started via the install symlink. Upgrade.** Also: sign-in at `/`, link back to the portal from the Paseo UI, port-80 support.
New in 0.1.1: app passwords for the Paseo mobile/desktop apps and app.paseo.sh (verified with Paseo's own client library; not yet with the real app binaries).
Known limitations: spaces (whole daemons) are the sharing unit; no viewer role; no team-credential broker.
