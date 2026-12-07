# Paseo Together

Let two (or more) people share one self-hosted [Paseo](https://github.com/getpaseo/paseo) installation: **username + password login, private by default,
deliberate sharing, separate GitHub identities** — without modifying Paseo.

**Status: v0.5.0.** Sign-in, private spaces, sharing, app passwords, two-administrator management and a Paseo-styled portal are implemented and tested against real Paseo 0.19.2,
including the stock Paseo web UI in a real browser. OS-level isolation between users depends on the root installer and **has not been verified on a real host yet**: read [docs/test-report.md](docs/test-report.md).

```
browser/app ─HTTPS─▶ Cloudflare Tunnel ─▶ gateway (login, sessions, ACL, audit)
                                          ├──▶ Paseo daemon "sam"   (Unix user pt-u-…, 127.0.0.1:182xx)
                                          ├──▶ Paseo daemon "jay"   (Unix user pt-u-…, 127.0.0.1:182xx)
                                          └──▶ Paseo daemon "team"  (shared space, members only)
```
* **Space** = one isolated Paseo daemon. Everyone has a private personal space; create shared spaces and invite people (owner/editor).
* **Apps:** the Paseo mobile/desktop apps and app.paseo.sh connect with per-user, per-space, revocable *app passwords* (Apps & devices in the portal).
* Sign in at the site root; you land in the stock Paseo UI for your space (connected automatically, no host setup). The portal (`/_pt/`, or the green **P** edge tab inside Paseo) handles projects, sharing, apps & devices, GitHub, account and admin (two or more administrators supported).
* **Shared Claude logins:** admins add a login once and choose who gets it (Admin → Shared logins); it is delivered to each environment automatically.
* Operate with one command: `sudo paseo-together doctor | create-admin | config | backup | logs`.
* Docs: [architecture decision](docs/architecture-decision.md) · [threat model](docs/threat-model.md) · [deployment](docs/deployment.md) · [test report](docs/test-report.md)

## Team mode (recommended for people who trust each other)
One shared Paseo, separate sign-ins, per-account project lists:
```bash
curl -fsSL https://github.com/palermostest25/paseo-together/releases/latest/download/upgrade.sh | sudo bash -s -- --team
```
* Everyone uses the existing Paseo on the machine, so its Claude, Codex and GitHub logins work for everyone with nothing to set up.
* You only see projects shared with you. Open a project, click the green **P** tab, tick who can see it.
* It stops accidents, not people: anyone with an account can run agents and terminals on the machine, and commits use the shared Git identity.
* `sudo paseo-together team off` returns to private environments per person.

## Develop
```bash
npm ci
npm run typecheck && npm test            # unit + gateway tests (no Paseo needed)
npm run test:integration                 # (also runs the jsdom UI tests)
PT_E2E_TOOLS=… npm run test:e2e         # optional real-Chromium test, see tests/e2e/README.md
# needs `npm i -g @getpaseo/cli@0.19.2`; set PT_PASEO_CLI_DIR / PT_PASEO_BIN if not in /usr/lib, /usr/bin
bash scripts/build-release.sh            # → build/paseo-together-<ver>.tgz + SHA256SUMS
```
Requires Node ≥ 22.13 (`node:sqlite`). Runtime deps: `ws`, `bcryptjs`. No native modules.

## Not yet
Per-project sharing/migration, viewer role, team provider credential brokering, plugin allow-listing, MFA, automated Accounts-plugin install. See the architecture doc.

License: Apache-2.0 (see `LICENSE`, `NOTICE`). Contains no Paseo source code.
