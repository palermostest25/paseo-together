# Architecture decision: gateway + isolated per-user daemons (Option A)

Pinned against **@getpaseo/cli 0.19.2** (installed on the target host). Source references are to the installed package under
`@getpaseo/cli/node_modules/@getpaseo/server/dist/server/server/` (abbreviated `srv/`). Upstream: https://github.com/getpaseo/paseo (Apache-2.0).
Not yet pinned to an upstream git SHA: the npm tarball does not record one; do that before relying on line numbers across versions.

## What the installed Paseo can and cannot do

| Question | Finding (0.19.2) | Source |
|---|---|---|
| Is there a multi-user identity model? | **No.** One daemon password (bcrypt hash in `config.json`). Every successful credential yields the same principal `"owner"` with *all* permissions. | `srv/session-admission-auth.js:6-20`, `srv/websocket-server.js:294` |
| Is there fine-grained authorization? | Permissions exist (`workspace.read/write/manage`, `daemon.read/manage`, `tunnel.manage`, `hub.execute`) and every inbound message type maps to one, but they are **role-class, not per-resource**. Nothing says "this user may only see project X". | `srv/authorization/operation-permissions.js` (542 lines), `authorization/index.js` |
| How do HTTP calls authenticate? | Global bearer middleware compares the bearer to the bcrypt hash. Exempt: `/api/health`, and two self-authenticating routes (`/api/files/download`, `/mcp/agents`). | `srv/auth.js:40-85` |
| How do WebSockets authenticate? | Either an `Authorization: Bearer` header / `paseo.bearer.*` subprotocol on the upgrade, **or** an in-band `hello.auth` message. A header credential grants owner admission *before* hello. Origin is checked against allowed origins/hostnames; absent Origin (non-browser) is allowed. | `srv/websocket-server.js:590-690`, `:1388-1530` |
| Can a plugin enforce per-user access? | Plugins run as child processes (`plugin-process.js`) with the daemon's Unix privileges and join through the same local-IPC `hello` as an owner-level client (`peer: local_ipc, clientId plugin:*`). They add UI/hooks, but cannot see or filter other clients' traffic. | observed in daemon logs; `srv/plugins/*` |
| Can config be locked from the in-app UI? | Yes: settings supplied via env (`PASEO_LISTEN`, `PASEO_RELAY_ENABLED`, `PASEO_WEB_UI_ENABLED`, …) become "override-controlled" paths. | `srv/config.js:484-545` |
| Does the shipped web UI work behind a proxy that authenticates for it? | **Yes, verified.** With a header credential injected by the proxy the UI connects without a password prompt (integration test). | `tests/integration/real-paseo.test.ts` |

## Decision

Option B (patch core + plugin) would mean re-implementing resource-level authorization across ~700 files and 200+ message types and
keeping that patch current, and it still would not isolate processes: all agents/terminals would run as one Unix user, which the
handoff itself says cannot protect users' credentials from each other. A plugin alone (the existing `bearyjd/users`) enforces nothing.

**Chosen: Option A.** An authenticating gateway in front of **one unmodified Paseo daemon per "space"**, each daemon running as its own
unprivileged Unix user with its own state directory, secret and loopback-only port.

* **Space** = unit of isolation and sharing. Every user has a *personal space* (single-owner, unshareable). Users can create *shared
  spaces*; members (owner/editor) are all effectively co-owners of that daemon — the honest consequence of one daemon = one trust domain.
* **Gateway** (`gateway/`): username/password (scrypt), server-side sessions, CSRF, origin checks, rate limiting, audit log, SQLite ACL
  (`users`, `sessions`, `spaces`, `space_members`, `audit_events`, `schema_migrations`). Proxies HTTP and WebSocket to the session's active space after
  `can(user, space, role, "space.use")`; **strips every client credential/identity header and injects the backend's secret**; closes live streams on
  logout/revocation/unshare/disable (and re-verifies all live streams every 5 s, so out-of-process DB changes also take effect).
* **Worker** (`worker/`): runs as the backend's Unix user; writes a hardened daemon config (loopback, relay off, bcrypt hash of a random 256-bit secret),
  launches `paseo daemon run` with an **allow-listed environment** (no inherited `GH_TOKEN`, `SSH_AUTH_SOCK`, provider keys), and serves a small fixed
  control API (GitHub status/login/logout, git identity) to the gateway over an outbound HMAC-authenticated socket.
* **Provisioner** (`worker/src/provision.ts`): the *only* root component. A systemd `.path` unit runs it when the gateway drops a request file; it
  re-validates the request against a strict regex, derives user/port/paths itself, creates a system user, writes the registry (root-owned), enables the unit.
* **Registry** holds only `ref → port`. The gateway derives the secret path itself, so a forged entry cannot redirect traffic off-loopback or make the
  gateway read an arbitrary file as a credential.

### Why the UI is a portal at `/_pt/` instead of Paseo sidebar sections
The bundled Paseo UI is a single-daemon app; plugin sidebar surfaces cannot list spaces that live in *other* daemons. Rather than fake it, the
portal (login, My projects / Shared with me, Manage access, GitHub, admin) lives at `/_pt/` and `Open` switches the session's active space, after which
`/` is the stock Paseo UI of that space. Switching spaces is therefore a page navigation, and **one browser session has one active space** (two tabs on two spaces share the setting). A future plugin could add a "Spaces" link inside the Paseo UI.

## Known gaps vs. the handoff (see `docs/test-report.md` for status)
* Per-project sharing is not implemented: the shared unit is a *space* (a whole daemon). Moving an existing project between spaces is not implemented.
* Viewer role not implemented (cannot be enforced per-connection without frame filtering). Roles: owner, editor.
* Native desktop/mobile apps cannot use cookie auth. **Solved in v0.1.1** with *app passwords*: a `pt_...` token (shown once, SHA-256 at rest, bound to one user+space, revocable) that the Paseo client presents exactly as it presents a daemon password (`Authorization: Bearer`, `paseo.bearer.*` subprotocol). The gateway authorizes the token on every request/upgrade, adds CORS for bearer callers (app.paseo.sh), and answers missing/incorrect credentials like a password-protected daemon (`hello.rejected` + close 4401) so apps show their password prompt. Verified with Paseo's own client library; **not yet verified with the actual iOS/Android/desktop app binaries**.
* Accounts plugin is **per daemon** (accounts, bindings, `homes/<id>` credential dirs live under each `PASEO_HOME`), which fits this model — install it into each backend; not yet automated.
* Shared team/API provider credentials: not implemented. Anything placed in a shared space is readable by every member with a terminal.
