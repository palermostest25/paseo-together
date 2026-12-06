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

## 4. Make the gateway the main thing: port 80 (and old Paseo on 18080)
Target layout: **gateway on `127.0.0.1:80`** (Cloudflare Tunnel origin stays `http://localhost:80`, so nothing changes in Cloudflare) and your original Paseo on **`0.0.0.0:18080`** (LAN, same password as before). Signed-out visitors to `https://paseo.denby.dev/` see the sign-in page directly; no `/_pt` needed. Inside the Paseo UI a small round link (bottom-right) returns to the portal.

Do this only after the gateway answers on its current port (`curl -sS http://127.0.0.1:18080/_pt/readyz` -> `{"ok":true}`).
**Restarting the old Paseo stops every agent/session running inside it** (including any chat that is itself running in that Paseo) - do it when that is fine.
```bash
# 1. move the OLD Paseo to 18080
cp /home/paseo/.paseo/config.json /home/paseo/.paseo/config.json.bak-before-together
sed -i 's|"listen": "0.0.0.0:80"|"listen": "0.0.0.0:18080"|' /home/paseo/.paseo/config.json
grep '"listen"' /home/paseo/.paseo/config.json
systemctl restart paseo.service
# 2. move the GATEWAY to 80 (the unit already grants CAP_NET_BIND_SERVICE)
sed -i 's|^PT_LISTEN=.*|PT_LISTEN=127.0.0.1:80|' /etc/paseo-together/gateway.env
systemctl restart paseo-together-gateway
sleep 3; curl -sS http://127.0.0.1:80/_pt/readyz
```
To test that the gateway can bind a low port WITHOUT touching the old Paseo, first set `PT_LISTEN=127.0.0.1:81`, restart it, `sleep 3`, and `curl -sS http://127.0.0.1:81/_pt/readyz`.
Rollback: restore `config.json.bak-before-together`, set `PT_LISTEN=127.0.0.1:18080`, restart both services.
The gateway deliberately stays on loopback: it serves sign-in cookies marked Secure, which only work over the HTTPS hostname.

## 5. Phone, apps, app.paseo.sh
* **Browser (phone/desktop):** open `https://paseo.denby.dev/`, sign in. Add to home screen for an app-like PWA.
* **Paseo mobile/desktop apps and app.paseo.sh:** in the portal (round link in the Paseo UI, or `/_pt/`) open **Apps & devices**, pick a space, name the device, **Create app password** (shown once). In the Paseo app: *Add host* -> `paseo.denby.dev`, port `443`, TLS on, password = the app password. For a second space (e.g. a shared one) create another app password and add it as a second host. Hosts you added earlier with the old Paseo password must be removed and re-added.

## 6. Operate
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
