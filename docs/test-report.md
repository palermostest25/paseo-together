# Test report — v0.3.0

Environment: Debian 13 LXC, Node 22.23, **Paseo 0.19.2 (real daemons)**, run as an unprivileged user **without root/sudo or systemd access** (a real headless Chromium was used for the browser checks).
Automated: **65 tests pass, 0 fail**, plus 1 optional real-browser test (`npm run typecheck && npm test && npm run test:integration`; `PT_E2E_TOOLS=… npm run test:e2e`).

| Suite | Tests | What it covers |
|---|---|---|
| `gateway/test` | 34 | policy, **shared logins (admin-only, write-only secrets, per-person delivery via a fake worker on the real control hub, live revoke/rotate/delete, late-connecting workers, storage permissions, no secret in audit)**, connection-hint rewrite, trusted-proxy IP handling, two-administrator promote/demote with last-admin guard, scrypt, tokens, rate limiter, login/logout, concurrent sessions, CSRF, origin/host checks, header stripping + secret injection, ACLs, share/unshare with live-WebSocket cut, sweeper, expiry, password change, forced change, disable user, audit hygiene |
| `worker/test` | 14 | env allow-list, forced daemon config, **credential delivery (merge/preserve/revoke/idempotent/0600, hostile input rejected and never echoed, corrupt user file untouched)**, device-flow parser, GitHub identity isolation (fake `gh`; real `gh` with an empty config dir), provisioner validation (hostile input), EPIPE crash regression |
| `tests/integration` | 11 | **real Paseo 0.19.2** daemons launched by our worker behind the real gateway; Paseo's own client library connecting through the gateway without any daemon password; **the same client library used as a native app with only an app password (no cookie/Origin), incl. "password required"/"incorrect password" errors**; Sam's project absent from Jay's daemon; worker↔hub HMAC control channel incl. impostors; killing one backend doesn't affect another; **shared login delivered by the real worker into only the target user's home and the real `claude` binary then reports `authMethod: oauth_token` (fake token), logged out again after revoke** |
| `tests/ui` | 6 | `portal.js` executed in **jsdom** against the real gateway: sign-in error/success, admin vs member nav, sign-out, shared space + invite (XSS-safe), app password create/revoke, add a second administrator end-to-end, shared logins add/see/remove, no inline styles |
| `tests/e2e` | 1 (optional) | **real Chromium + real Paseo daemon + the stock Paseo web UI** through the gateway: sign in, land in the workspace, host auto-registered, no credential in browser storage, portal edge tab present. Verified to fail without the connection-hint fix |

Also done by hand with real Chromium: screenshots of every portal screen at desktop and phone sizes, dark and light (layout, wrapping, focus ring, dialogs).

## Bugs found and fixed
0. **(found on the first real install, NOT by my tests) Gateway and provisioner exited silently when started via a symlink.** My tests ran the code directly, never through `/opt/paseo-together/current`. Regression tests now launch both through a symlink (verified failing without the fix). Fixed in v0.1.2; v0.1.0 and v0.1.1 are affected.

0b. **(found by a real browser, v0.2.0)** After sign-in the stock Paseo UI showed "Welcome to Paseo: Connect your computer": the daemon injects a connection hint built from the Host header, which behind the gateway is its private loopback address. Fixed by rewriting the hint; guarded by the real-browser test.
0c. **(v0.2.0)** The old portal used inline `style=` attributes, which the page's own CSP silently blocked in real browsers; the new portal uses none (asserted by tests).
0d. **(v0.2.0)** My own jsdom tests had a false pass: synthetic `Event("click")` does not submit forms in jsdom, so confirm dialogs were never exercised. Helpers now use real `MouseEvent`s and assert outcomes, not dialog text.

0e. **(found by a real browser, v0.2.0)** Switching between a private and a shared space kept the first daemon's identity in the browser's stored host entry (and a previous user's cached state would survive on a shared browser). The portal now clears the app's browser storage on sign-in/sign-out/space switch; covered by the real-browser test.

0f. **(v0.3.0)** My storage clean-up wiped Paseo's personal preferences too, so setup screens could return at every sign-in. It now keeps an explicit allow-list of preference keys and clears the rest.
**Shared Claude logins: what is and is not verified.** Verified: the mechanism with the real `claude` binary (a token in `~/.claude/settings.json` is used for requests: fake tokens get "401 OAuth access token is invalid" instead of "Not logged in"), the real worker, the real control hub, the admin API and UI. **Not verified: a real subscription token on a real host through the stock Paseo UI**, and that Paseo's provider status page reflects it.

## Bugs found by these tests and fixed before release
1. **Worker crash on `EPIPE`** (found by an intermittent integration failure, ~1 run in 5): a child (`gh`) exiting before reading stdin raised an unhandled stream error that killed the worker and orphaned its control connection. Fixed; deterministic regression test fails 3/3 without the fix.
2. **Login error message never shown** (found by the jsdom test): the portal re-rendered on the 401 and wiped "Incorrect username or password".
3. **Path-block bypass** (found in self-review, then tested): `/mcp` block was case-sensitive and checked the parsed URL; now matched on a normalized raw target, and non-origin-form / encoded-slash / dot-segment targets are rejected with 400.
4. **Backup file was world-readable** (found by running the CLI): now `0600`.
5. **Registry design** allowed a forged entry to point the gateway at an arbitrary secret file; redesigned so the registry holds only a port.
6. Backend secret file group (needs setgid dir so the gateway can read it): fixed in the provisioner; **verify on the host** (deployment checklist step 3).

## Acceptance matrix (handoff §10)

Legend: **PASS** automated and passing · **PARTIAL** part verified, gap stated · **NOT TESTED** · **NOT IMPLEMENTED**.

| Test | Status | Notes |
|---|---|---|
| First-run setup | PARTIAL | `ptctl create-admin` verified manually: no default credentials, ≥12-char password enforced, DB mode 600. Second user via admin API/UI tested (temp password, forced change). Not run under the real systemd/root install. |
| Login/logout | PASS | concurrent sessions, wrong password, logout invalidates only that session |
| Cross-device login | PASS | independent sessions per login (same mechanism) |
| Private project | PASS | at the daemon level with real Paseo: Sam's project is absent from Jay's workspace list |
| Direct API access | PASS | Jay cannot select, list, inspect, share or archive Sam's space by id (404); client-supplied bearer ignored |
| Execution isolation | **NOT TESTED** | Requires the root installer (one Unix user per backend). In this run all processes share one Unix user, so **isolation is unproven here**. |
| Direct bypass | PARTIAL | direct daemon access without the secret fails; relay disabled; control channel impostors rejected. Not tested: relay/pairing lock through the UI, local CLI/IPC across distinct Unix users, LAN firewalling. |
| Share | PASS | owner invites, editor uses; editor cannot share onward (403) |
| Unshare | PASS | access, stale space id, live WebSocket and reconnect are all cut/fall back to the private space |
| Concurrent editing | NOT IMPLEMENTED | relies on Paseo's own worktrees inside a shared daemon; no extra protection |
| Move project | NOT IMPLEMENTED | spaces are the sharing unit; no migration tool yet |
| Separate GitHub | PARTIAL | per-backend `GH_CONFIG_DIR`/`HOME`/`GIT_CONFIG_GLOBAL`, env scrub, real-`gh` empty-config check, status through the full hub→worker→gh path. **Real device login, push, PR creation, authorship not exercised** (needs an interactive GitHub login). |
| GitHub logout | PASS | with fake `gh`: one backend's logout leaves the other's login intact |
| Provider selection | NOT IMPLEMENTED | each backend has its own providers/Accounts plugin by construction; no shared/team profile management, no automated plugin install |
| Management | PARTIAL | two administrators, promote/demote with last-admin guard, disable/enable, reset password, sign-out-everywhere, activity log: all tested. Plugin allow-listing for shared spaces not implemented |
| Session security | PASS | expiry (absolute+idle), CSRF, rate limiting, revoked sessions, unauthorized/cross-origin WebSocket |
| Mobile usability | PARTIAL | verified in real Chromium at phone width (layout, tab bar, dialogs, forms); **not on a real phone** (touch, keyboards, safe areas, home-screen PWA) |
| Native apps / app.paseo.sh | PARTIAL | verified with Paseo's own client library (the code the apps share) incl. CORS preflight and auth errors; **not tried with the real iOS/Android/desktop binaries or the hosted app.paseo.sh**. The in-browser Paseo UI is verified in real Chromium |
| Restart/reboot | NOT TESTED (first real install exposed the symlink bug above) | needs the systemd install; units pass `systemd-analyze verify` syntax checks only |
| Upgrade/rollback | NOT TESTED | `install.sh`/`rollback.sh` written and `bash -n` checked; tarball builds reproducibly; never executed as root |
| Secrets | PARTIAL | tests assert the daemon secret/hashes never appear in browser responses or audit rows. Logs/diagnostics not scanned. |

**Therefore this release is NOT labeled secure multi-tenancy.** The gateway/ACL/session layer is tested; OS-level isolation, reboot behavior and real GitHub flows
must be verified on the target after running the installer (checklist in `docs/deployment.md`).
