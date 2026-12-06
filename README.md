# Paseo Together

Let two (or more) people share one self-hosted [Paseo](https://github.com/getpaseo/paseo) installation: **username + password login, private by default,
deliberate sharing, separate GitHub identities** — without modifying Paseo.

**Status: v0.1.0 pre-release.** The gateway, ACL, sessions, sharing and control channel are implemented and tested against real Paseo 0.19.2.
OS-level isolation between users depends on the root installer and **has not been verified yet** — read [docs/test-report.md](docs/test-report.md) first.

```
browser ──HTTPS──▶ Cloudflare Tunnel ──▶ gateway :18080 (login, sessions, ACL, audit)
                                          ├──▶ Paseo daemon "sam"   (Unix user pt-u-…, 127.0.0.1:182xx)
                                          ├──▶ Paseo daemon "jay"   (Unix user pt-u-…, 127.0.0.1:182xx)
                                          └──▶ Paseo daemon "team"  (shared space, members only)
```
* **Space** = one isolated Paseo daemon. Everyone has a private personal space; create shared spaces and invite people (owner/editor).
* **Apps:** the Paseo mobile/desktop apps and app.paseo.sh connect with per-user, per-space, revocable *app passwords* (Apps & devices in the portal).
* The stock Paseo UI is served per space; the portal at `/_pt/` handles login, spaces, sharing, GitHub and admin.
* Docs: [architecture decision](docs/architecture-decision.md) · [threat model](docs/threat-model.md) · [deployment](docs/deployment.md) · [test report](docs/test-report.md)

## Develop
```bash
npm ci
npm run typecheck && npm test            # unit + gateway tests (no Paseo needed)
npm run test:integration                 # needs `npm i -g @getpaseo/cli@0.19.2`; set PT_PASEO_CLI_DIR / PT_PASEO_BIN if not in /usr/lib, /usr/bin
bash scripts/build-release.sh            # → build/paseo-together-<ver>.tgz + SHA256SUMS
```
Requires Node ≥ 22.13 (`node:sqlite`). Runtime deps: `ws`, `bcryptjs`. No native modules.

## Not in v0.1
Per-project sharing/migration, viewer role, team provider credential brokering, plugin allow-listing, MFA, automated Accounts-plugin install. See the architecture doc.

License: Apache-2.0 (see `LICENSE`, `NOTICE`). Contains no Paseo source code.
