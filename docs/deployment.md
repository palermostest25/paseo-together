# Deployment (Debian LXC)

The installer **never touches** the existing `paseo.service`, its port, `/home/paseo/.paseo`, or any Cloudflare setting.
Paseo Together runs beside it, by default on port **18080**, and you choose how to expose it.

Everyday operations use one command: `sudo paseo-together <doctor | create-admin | set-role | reset-password | enable | list-users | config | backup | logs | version>`.

## 1. Install or upgrade
No GitHub login is needed (the repository is public):
```bash
cd /tmp && V=0.2.0
curl -fsSLO https://github.com/palermostest25/paseo-together/releases/download/v$V/paseo-together-$V.tgz
curl -fsSLO https://github.com/palermostest25/paseo-together/releases/download/v$V/SHA256SUMS
sha256sum -c SHA256SUMS
tar -xzOf paseo-together-$V.tgz package/scripts/install.sh > install.sh      # read it before running
sudo bash install.sh --tarball paseo-together-$V.tgz --sha256 "$(cut -d' ' -f1 SHA256SUMS)"
```
Upgrades are the same command (your `/etc/paseo-together/gateway.env`, users and data are kept; the gateway restarts, backends keep running).

## 2. First administrator
```bash
sudo paseo-together create-admin sam          # asks for a password; there is no default
sudo paseo-together doctor                    # green ticks everywhere = healthy
```
Add your friend in the portal: **Admin → Add user**. A strong temporary password is suggested; hand it to them once; they choose their own at first sign-in.
Each new user gets a private Paseo environment within seconds ("Preparing…" turns into "Open"). Promote a second administrator with **Admin → Make admin**
(or `sudo paseo-together set-role jay admin`). Administrators manage accounts only; nobody can open another person's private projects.

## 3. Share projects and Claude logins
**A project you share with a friend** lives in a *shared space*, a separate Paseo environment you both use:
1. Portal → **Projects → New shared space** (name it, e.g. "Sam & Jay").
2. **Manage access** on that space → add `jay` as an **Editor** (Owner can also manage access). Confirm the warning: everything in a shared space is visible to everyone in it.
3. Jay signs in → **Projects → Shared spaces → Open** (or an app password for that space under **Apps**).
Open it yourself the same way, then add or clone projects inside it. Projects already in your private space are not moved automatically; push them to Git and clone them into the shared space.
Removing someone is immediate and cuts any open session. Your private space is never visible to anyone, administrators included.

**Claude logins everyone can use** (no one has to log in to Claude themselves): Portal → **Admin → Shared logins → Add login**, or from the host: `sudo paseo-together add-login claude "Team Claude" /path/to/token-file` (then delete the file).
On any computer where Claude Code is signed in with your subscription run `claude setup-token` and paste the token it prints (or add an Anthropic API key). Choose **Everyone** (including people added later) or **Only people I choose**.
It is delivered into each person's private environment within seconds and applies to their next Claude session; running agents are not restarted. Remove or change access any time and it is taken back the same way.
* People with access can use it from inside their own environment, so treat it like sharing the password. To cut someone off permanently, remove their access **and** revoke the token in your Claude account.
* A shared space uses its creator's logins. If someone has more than one login of the same kind, the oldest wins.
* Secrets are stored write-only in `/var/lib/paseo-together/gateway/credentials/` (0700, owned by the gateway; included in `paseo-together backup`), never shown in the UI, API, logs or audit log.

## 4. Put it on the internet (Cloudflare Tunnel)
Point a tunnel hostname (e.g. `paseo.denby.dev`) at the gateway: `http://<this-host-ip>:81` in the example below. Then tell the gateway what its public address is:

**Tunnel (`cloudflared`) on the SAME machine** (gateway stays private on loopback):
```bash
sudo paseo-together config set PT_PUBLIC_URL=https://paseo.denby.dev PT_ALLOWED_HOSTS=paseo.denby.dev PT_LISTEN=127.0.0.1:18080 PT_TRUST_LOOPBACK_PROXY=1
# tunnel service URL: http://localhost:18080
```
**Tunnel on ANOTHER machine** (e.g. a LAN box): the gateway must listen on the LAN, and should trust that machine to report real client IPs:
```bash
sudo paseo-together config set PT_PUBLIC_URL=https://paseo.denby.dev PT_ALLOWED_HOSTS=paseo.denby.dev PT_LISTEN=0.0.0.0:81 PT_TRUSTED_PROXIES=<tunnel-machine-LAN-IP> PT_COOKIE_SECURE=
# tunnel service URL: http://<this-host-LAN-IP>:81
```
Keep this host's firewall closed to the internet so only your tunnel can reach port 81. (`PT_COOKIE_SECURE=` empty means "derive from the https address": sign-in cookies are Secure.
Setting `PT_COOKIE_SECURE=0` is only for plain-http LAN testing; `doctor` warns about it.) To use a different port, change `PT_LISTEN` and the tunnel URL together.

Sign-in works at `https://paseo.denby.dev/` directly: no `/_pt` hop. After signing in you land in the normal Paseo UI; a small green **P** tab on the right edge opens the portal
(projects, sharing, apps & devices, GitHub, account, admin). The portal is also at `/_pt/`.

## 5. Phones, tablets, desktop apps, app.paseo.sh
* **Browser (phone/desktop):** open the address, sign in. "Add to Home Screen" gives an app-like icon.
* **Paseo mobile/desktop apps and app.paseo.sh:** portal → **Apps** → name the device, pick a space, **Create app password** (shown once). In the app: *Add host → Direct connection* → host `paseo.denby.dev`, port `443`, TLS on, password = the app password.
  One app password opens exactly one space; make another for a shared space. Revoke any time (the device is cut off immediately). Hosts added earlier with the old shared Paseo password must be removed and re-added.

## 6. Verify on the real host (things only the root install can prove)
1. `sudo paseo-together doctor` passes (it checks service state, health, secret-file permissions `640 <user>:pt-gateway`, the old `paseo.service`).
2. OS isolation: `sudo -u pt-u-<sam> cat /var/lib/paseo-together/backends/u-<jay>/home/.paseo/config.json` → *Permission denied*; same for `/var/lib/paseo-together/secrets/u-<jay>/daemon-secret`.
3. Two phones/browsers, two users: each sees only their own projects. Share a space and unshare it while the other person has it open → their page disconnects.
4. Each user: portal → **GitHub** → connect, then `git clone/push` a throwaway repo from a Paseo terminal in their own space.
5. `sudo reboot`; afterwards `sudo paseo-together doctor` is green again. (Running agent turns are interrupted by a restart; sessions and history persist.)

Other provider logins (Codex, …) are per user: open a Paseo terminal in your space and run the provider's own login. Credentials land in *your* environment only. Claude can instead be shared (section 3).

## 7. Optional: make the gateway the main thing on port 80
Move your original Paseo off port 80 and give port 80 to the gateway. **Restarting the old Paseo stops every agent session running inside it (including a chat running in that Paseo).**
```bash
cp /home/paseo/.paseo/config.json /home/paseo/.paseo/config.json.bak-before-together
sed -i 's|"listen": "0.0.0.0:80"|"listen": "0.0.0.0:18080"|' /home/paseo/.paseo/config.json && systemctl restart paseo.service
sudo paseo-together config set PT_LISTEN=0.0.0.0:80        # the unit may bind low ports (CAP_NET_BIND_SERVICE only)
sleep 3; curl -sS http://127.0.0.1:80/_pt/readyz
```
Rollback: restore `config.json.bak-before-together`, `sudo paseo-together config set PT_LISTEN=0.0.0.0:81`, restart both services.

## 8. Operate
| Task | Command |
|---|---|
| Health of everything | `sudo paseo-together doctor` |
| Settings | `sudo paseo-together config` / `config set KEY=VALUE` (restarts the gateway; previous file kept as `.bak`) |
| Lost admin access | `sudo paseo-together set-role <user> admin` · `reset-password <user>` · `enable <user>` |
| Logs | `sudo paseo-together logs [gateway\|backends\|provision]` |
| Backup (gateway DB + registry) | `sudo paseo-together backup /var/backups/paseo-together` |
| Full backup | Proxmox `vzdump` of the container (**user homes hold credentials**: encrypt and restrict) |
| Upgrade | re-run step 1 with the new version (take a backup first) |
| Rollback | `sudo /opt/paseo-together/current/scripts/rollback.sh <old-version> [/var/backups/…/gateway-<stamp>.db]` |
| Remove someone's access | Admin → Disable (sessions and app passwords revoked, streams closed; data stays on disk) |

Settings reference (`/etc/paseo-together/gateway.env`): `PT_PUBLIC_URL`, `PT_ALLOWED_HOSTS` (comma list of hostnames), `PT_LISTEN` (`host:port`),
`PT_COOKIE_SECURE` (`0`/`1`; empty = derive), `PT_TRUST_LOOPBACK_PROXY` (`1` if cloudflared is on this host), `PT_TRUSTED_PROXIES` (comma list of proxy IPs), `PT_CREDENTIALS_DIR` (default: next to the database), plus storage paths.
