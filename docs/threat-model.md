# Threat model

## Boundaries that are real (when installed with the root installer)
1. **Gateway auth/ACL** — every request, WebSocket upgrade and portal API call is authenticated by a server-side session and authorized by `policy.can()` *per request*. Tested.
2. **Daemon secret** — each daemon only accepts a 256-bit random bearer; clients never learn it; loopback only. Tested (direct unauthenticated and guessed-bearer calls fail).
3. **Unix-user separation** — one system user per backend, `0700` homes, `0750 user:pt-gateway` secret directories, no shared groups. *Provisioned by the installer; NOT verified in this repository's test run (no root available).*
4. **Control channel** — workers connect out and prove identity by HMAC over a random nonce with their own secret; replies are scoped to the authenticated ref. Tested incl. impostors.
5. **Provisioner input validation** — queue files are untrusted; strict regex, derived names, quarantine on mismatch. Unit-tested.

## Not boundaries (deterrence or best-effort)
* In **dev mode / any setup where backends share one Unix user**, nothing separates users' terminals from each other's files. Do not use it for real separation.
* Users inside a space can run arbitrary commands as that space's Unix user. A shared space is one trust domain: any member can read everything in it, including provider/GitHub credentials stored there.
* Loopback ports are reachable by every local Unix user; protection is the secret, not the port. (Optional defense in depth: nftables `meta skuid` rules per backend port — not shipped, untested.)
* Revocation cannot recall clones, screenshots, or files already downloaded; it only stops future access and cuts live streams.
* Admins can create/disable users and reset passwords (and therefore sign in as them). That is an inherent power of a password-resetting admin; it is audited, and admins get **no** implicit access to space contents via the API, but an admin with root on the host can read anything.
* The host root user, Proxmox host and Cloudflare account are fully trusted.

## App passwords (native apps / app.paseo.sh)
* 256-bit random `pt_...` tokens, SHA-256 at rest, shown once, max 20/user, each bound to **one space** and re-authorized (membership, disabled, archived) on every request and by the 5-second sweeper.
* Revoked immediately (live streams closed) on: manual revoke, unshare, user disable, admin password reset. A user changing their own password does **not** revoke them (revoke devices individually or via admin reset).
* A bearer token is not an ambient credential, so Origin/CSRF checks do not apply to it; CORS is granted to bearer callers only and never with credentials. Failed guesses are rate limited per client IP.
* A leaked app password = full access to that one space until revoked. Treat it like a password; revoke lost devices from the portal.

## Threats considered
| Threat | Mitigation |
|---|---|
| Password guessing | scrypt N=2^15; per-IP and per-username lockout; identical errors and timing for unknown users |
| Session theft | opaque 256-bit token, SHA-256 at rest, `HttpOnly; SameSite=Lax; Secure` (+`__Host-` prefix over HTTPS), 7-day idle / 30-day absolute expiry, password change revokes other sessions |
| CSRF / login CSRF | same-origin check on every state-changing request incl. proxied ones; per-session CSRF header on portal API; cross-site WebSocket blocked by Origin check |
| Host-header / SSRF | allow-listed hosts; registry can only yield `127.0.0.1:<port>`; secret path derived, never read from client or registry |
| Header spoofing | `Authorization`, `Cookie`, `X-Forwarded-*`, `CF-Connecting-IP` etc. stripped before proxying; client IP trusted only from a loopback peer when explicitly enabled |
| Bypass via relay/pairing | relay disabled and env-locked in each daemon |
| Credential leakage via env | worker builds the daemon environment from an allow-list; `GH_CONFIG_DIR`/`HOME`/`GIT_CONFIG_GLOBAL` are per backend |
| Malicious queue file → root | provisioner re-validates; request can only choose a ref of the form `[us]-<10 hex>` and personal/shared |
| Stale access after unshare | membership removal deletes the row, closes live sockets immediately, resets the session's active space; 5 s sweeper backstops |

## Residual risks to read before inviting anyone
* The Paseo UI inside a space can enable features (e.g. installing plugins) in *that space's* daemon; for shared spaces that affects all members.
* `/api/files/download` and its capability tokens are daemon-generated; they are only reachable after gateway auth.
* The gateway holds every backend's daemon secret (it must, to proxy). Compromise of the gateway user = access to all spaces. It runs as an unprivileged, hardened service.
* No MFA in v0.1. Put Cloudflare Access in front if you want it.

## Shared provider logins (v0.3.0)
* **What it is:** an administrator stores a Claude subscription token (or Anthropic API key) once; the gateway pushes it over the authenticated control channel into the settings of each entitled person's own private environment (`~/.claude/settings.json` `env` block, 0600, only the two Claude variables, strictly validated; the user's other settings are preserved and a corrupt file is never overwritten).
* **Deliberate trade-off:** anyone with access can read the token from inside their environment (their agents run commands there). This is inherent to sharing a login. Mitigations: admin-controlled per-person access, immediate removal on revoke, write-only storage, and the instruction to also revoke the token at the provider when someone must be cut off.
* **Not exposed:** secrets are never returned by any API, never in the DB (only a short hint), audit log or logs; the vault is 0600 in a 0700 directory owned by the gateway user; non-admins cannot list or change logins; the worker accepts only the two known variable names and token-shaped values and never echoes values in errors.
* **Residual risks:** the control socket carries the secret to the intended worker only (HMAC-authenticated per backend) on the local machine; a compromised gateway user or root can read the vault (same as the database); backups contain the vault (encrypt them).

## Team mode (v0.5.0)
Deliberately NOT isolation. All accounts drive one daemon as one Unix user with its owner permissions; the gateway only filters what each
account is shown and refuses requests naming another's project, workspace or chat. Any member can read other projects through a terminal
or an agent, use every provider and Git login, and change daemon settings. Use it only for people you trust with the whole machine.
The gateway holds a copy of the daemon's local credential (0640 root:pt-gateway); browsers and apps never receive it.
Filtering is tied to Paseo's 0.19 protocol: after a Paseo upgrade, check that a second account still sees only its own projects.
