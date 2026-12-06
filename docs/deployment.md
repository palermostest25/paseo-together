# Deployment (Debian LXC)

The installer **never touches** the existing `paseo.service`, port 80, `/home/paseo/.paseo`, or Cloudflare settings. Paseo Together is staged on port **18080**.

## 1. Install (root, staged)
```bash
# from the GitHub release (private repo: download with your authenticated gh, no tokens in URLs)
gh release download v0.1.0 -R palermostest25/paseo-together -p 'paseo-together-0.1.0.tgz' -p SHA256SUMS
sha256sum -c SHA256SUMS
tar -xzOf paseo-together-0.1.0.tgz package/scripts/install.sh > install.sh   # read it before running
sudo bash install.sh --tarball paseo-together-0.1.0.tgz --sha256 "$(cut -d' ' -f1 SHA256SUMS)" --dry-run
sudo bash install.sh --tarball paseo-together-0.1.0.tgz --sha256 "$(cut -d' ' -f1 SHA256SUMS)"
sudoedit /etc/paseo-together/gateway.env        # set PT_PUBLIC_URL / PT_ALLOWED_HOSTS
```

## 2. First administrator (terminal, once; no default password)
```bash
sudo -u pt-gateway bash -c 'set -a; . /etc/paseo-together/gateway.env; set +a; exec node --disable-warning=ExperimentalWarning /opt/paseo-together/current/gateway/dist/cli.js create-admin sam'
sudo systemctl start paseo-together-gateway
```
Open `http://<lxc-ip>:18080/_pt/`, sign in. **Administration → Add a user** creates your friend with a temporary password; they must choose their own at first sign-in.
Each new user gets a personal backend (provisioned within seconds; "Preparing…" turns into "Open").

## 3. Verify before cutover (checklist — these are the tests not run in CI)
1. `systemctl list-units 'paseo-together-backend@*'` shows one unit per user; `ps -o user= -C node` shows distinct `pt-u-…` users.
2. As Sam's backend user, confirm you cannot read Jay's data: `sudo -u pt-u-<sam> cat /var/lib/paseo-together/backends/u-<jay>/home/.paseo/config.json` → *Permission denied*; same for `/var/lib/paseo-together/secrets/u-<jay>/daemon-secret`.
3. `curl -s localhost:<backend port>/api/status` → 401 (the secret is required). `ls -l /var/lib/paseo-together/secrets/u-*/daemon-secret` must show `-rw-r----- pt-u-… pt-gateway` (gateway can read it; nobody else can).
4. Sign in on two browsers/phones as two users; confirm each sees only their own space; share a shared space and unshare it while the other user has Paseo open → their page disconnects.
5. Each user: portal → **Connect GitHub**, complete the code flow, then `git clone/push` a throwaway repo from a terminal in their own space and confirm authorship/credentials.
6. `sudo reboot`; confirm everything returns (`scripts/healthcheck.sh`). In-flight agent turns are interrupted by a restart; sessions and history persist on disk.

Provider logins (Claude Code, Codex, OpenCode) are per backend: open a terminal inside your space in Paseo and run the provider's own login (`claude`, `codex login`, …). Credentials land in *your* backend home only.

## 4. Reach it directly (phone, apps, browser) - no tunnels, no SSH
Use Cloudflare Tunnel with a **second hostname** so your current `paseo.denby.dev` keeps working while you test:

1. Cloudflare Zero Trust -> Networks -> Tunnels -> your tunnel -> *Public hostnames* -> **Add**: hostname `paseo-new.denby.dev` (any free name), service `HTTP` -> `localhost:18080`. WebSockets work by default.
2. On the LXC: `sudoedit /etc/paseo-together/gateway.env` and set
   `PT_PUBLIC_URL=https://paseo-new.denby.dev` and `PT_ALLOWED_HOSTS=paseo-new.denby.dev,paseo.denby.dev`, then `sudo systemctl restart paseo-together-gateway`.
3. **Phone/desktop browser:** open `https://paseo-new.denby.dev/_pt/`, sign in, tap **Open**. Add to home screen for an app-like PWA.
4. **Paseo mobile/desktop apps and app.paseo.sh:** in the portal open **Apps & devices**, pick a space, name the device, **Create app password**, copy it (shown once). In the Paseo app: *Add host* -> address `paseo-new.denby.dev`, port `443`, TLS on, password = the app password. Want a second space (e.g. a shared one) in the app? Create another app password for it and add it as a second host. Revoke any device from the same screen.

### Final cutover (only after you are happy)
Change the tunnel's `paseo.denby.dev` public hostname service from `localhost:80` to `localhost:18080` and set `PT_PUBLIC_URL=https://paseo.denby.dev`. Reverting the service back to `localhost:80` is the rollback. Keep `PT_TRUST_LOOPBACK_PROXY=1` (cloudflared connects from loopback) and keep the gateway bound to `127.0.0.1`.
Your existing projects remain in the original daemon (`/home/paseo/.paseo`); importing them into a personal space is a manual copy in v0.1.

## 5. Operate
| Task | Command |
|---|---|
| Status / health | `scripts/healthcheck.sh` · `systemctl status paseo-together-gateway` |
| Logs | `journalctl -u paseo-together-gateway -f` · `journalctl -u 'paseo-together-backend@*' -f` |
| Backup (gateway DB + registry) | `sudo scripts/backup.sh /var/backups/paseo-together` |
| Full backup | Proxmox `vzdump` of the container (**backend homes hold credentials**: encrypt and restrict) |
| Reset a password | `ptctl reset-password <user>` (revokes all sessions) or admin UI |
| Upgrade | install the new tarball with `install.sh` (switches `current` atomically; take `backup.sh` first) |
| Rollback | `sudo scripts/rollback.sh <old-version> [/var/backups/…/gateway-<stamp>.db]` |
| Remove a user's access | admin UI → Disable (sessions revoked, streams closed). Data stays on disk. |
