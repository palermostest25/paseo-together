import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { buildBackendEnv } from "./env.ts";
import { buildDaemonConfig } from "./daemon-config.ts";
import { applyCredentialEnv } from "./credentials.ts";
import { ghLogout, ghSetupGit, ghStartLogin, ghStatus, setGitIdentity, type LoginAttempt } from "./gh.ts";

interface Args {
  ref: string;
  base: string;
  secretsRoot: string;
  port: number;
  paseoBin: string;
  control?: string;
}

function parseArgs(argv: string[]): Args {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) m.set((argv[i] ?? "").replace(/^--/, ""), argv[i + 1] ?? "");
  const ref = m.get("ref") ?? "";
  if (!/^[a-z][a-z0-9-]{2,40}$/.test(ref)) throw new Error("invalid --ref");
  const port = Number(m.get("port"));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("invalid --port");
  return { ref, base: m.get("base") ?? "/var/lib/paseo-together/backends", secretsRoot: m.get("secrets-root") ?? "/var/lib/paseo-together/secrets", port, paseoBin: m.get("paseo-bin") ?? "/usr/bin/paseo", control: m.get("control") };
}

function atomicWrite(path: string, data: string, mode: number): void {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode });
  renameSync(tmp, path);
  chmodSync(path, mode);
}

function main(): void {
  const a = parseArgs(process.argv.slice(2));
  const home = join(a.base, a.ref, "home");
  const secretDir = join(a.secretsRoot, a.ref);
  mkdirSync(join(home, ".paseo"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, ".config", "gh"), { recursive: true, mode: 0o700 });
  mkdirSync(secretDir, { recursive: true, mode: 0o750 });

  // Secret: generated once, persisted; the daemon only ever sees its bcrypt hash.
  const secretFile = join(secretDir, "daemon-secret");
  let secret: string;
  if (existsSync(secretFile)) secret = readFileSync(secretFile, "utf8").trim();
  else {
    secret = randomBytes(32).toString("base64url");
    atomicWrite(secretFile, secret + "\n", 0o640);
  }
  const cfgPath = join(home, ".paseo", "config.json");
  let existing: Record<string, unknown> = {};
  try { existing = JSON.parse(readFileSync(cfgPath, "utf8")); } catch { /* fresh */ }
  atomicWrite(cfgPath, JSON.stringify(buildDaemonConfig(a.port, secret, existing), null, 2), 0o600);

  const child = spawn(a.paseoBin, ["daemon", "run", "--home", join(home, ".paseo")], { env: buildBackendEnv(home, {
    // Env-controlled settings are locked inside Paseo ("overrideControlledPaths"), so a user cannot re-enable relay/pairing
    // or rebind the listener from the in-app settings and thereby route around the gateway.
    PASEO_LISTEN: `127.0.0.1:${a.port}`,
    PASEO_RELAY_ENABLED: "false",
    PASEO_WEB_UI_ENABLED: "true",
  }), stdio: ["ignore", "inherit", "inherit"], cwd: home });
  child.on("exit", (code, sig) => {
    console.error(`[worker ${a.ref}] daemon exited code=${code} signal=${sig}`);
    process.exit(code ?? 1); // let systemd's Restart= policy handle recovery
  });
  const stop = () => { child.kill("SIGTERM"); setTimeout(() => process.exit(0), 10_000).unref(); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  REF = a.ref;
  if (a.control) startControl(a.control, home, secret);
  console.log(`[worker ${a.ref}] daemon starting on 127.0.0.1:${a.port}`);
}

/**
 * Control client. Connects OUT to the gateway's control socket, proves which backend it is by answering an HMAC challenge
 * with this backend's daemon secret, then serves a fixed set of validated operations. No shell, no arbitrary commands.
 */
function startControl(socketPath: string, home: string, secret: string): void {
  let attempt: LoginAttempt | null = null;
  const connect = () => {
    const sock = createConnection(socketPath);
    let buf = "";
    sock.on("connect", () => console.error(`[worker ${REF}] control: connected`));
    sock.on("error", (e) => console.error(`[worker ${REF}] control: socket error ${e.message}`));
    sock.on("close", () => { console.error(`[worker ${REF}] control: closed; reconnecting in 3s`); setTimeout(connect, 3000).unref(); });
    sock.on("data", (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: { t?: string; nonce?: string; id?: string; op?: string; name?: string; email?: string; env?: Record<string, unknown> };
        try { msg = JSON.parse(line); } catch { console.error(`[worker ${REF}] control: unparsable line (${line.length} bytes)`); return sock.destroy(); }
        if (msg.t === "challenge" && typeof msg.nonce === "string") {
          sock.write(JSON.stringify({ ref: REF, proof: createHmac("sha256", secret).update(msg.nonce).digest("hex") }) + "\n");
        } else if (msg.id) {
          const id = msg.id;
          void handle(msg).then((result) => sock.write(JSON.stringify({ id, result }) + "\n"), () => sock.write(JSON.stringify({ id, result: { error: "failed" } }) + "\n"));
        }
      }
    });
  };
  async function handle(req: { op?: string; name?: string; email?: string; env?: Record<string, unknown> }): Promise<unknown> {
    switch (req.op) {
      case "gh.status": return { ...(await ghStatus(home)), pending: attempt ? { code: attempt.code, url: attempt.url, expiresAt: attempt.expiresAt } : null };
      case "gh.login.start": {
        attempt?.cancel();
        attempt = await ghStartLogin(home);
        const mine = attempt;
        void mine.done.then(async (ok) => { if (ok) await ghSetupGit(home); if (attempt === mine) attempt = null; });
        return { code: attempt.code, url: attempt.url, expiresAt: attempt.expiresAt };
      }
      case "gh.login.cancel": attempt?.cancel(); attempt = null; return { ok: true };
      case "gh.logout": attempt?.cancel(); attempt = null; await ghLogout(home); return { ok: true };
      case "git.identity": await setGitIdentity(home, String(req.name ?? ""), String(req.email ?? "")); return { ok: true };
      case "cred.apply": {
        try { return { ok: true, ...applyCredentialEnv(home, req.env && typeof req.env === "object" ? req.env : {}) }; }
        catch (e) { return { ok: false, error: e instanceof Error ? e.message : "failed" }; } // never echo values
      }
      default: return { error: "unknown op" };
    }
  }
  connect();
}

let REF = "";
main();
