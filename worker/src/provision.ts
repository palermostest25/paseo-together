// Privileged provisioner. Runs as root (via paseo-together-provision.service, triggered by a .path unit) and consumes
// requests dropped by the unprivileged gateway. The queue is UNTRUSTED INPUT: every field is re-validated here and the
// only things a request can influence are (a) a validated ref and (b) whether it is "personal" or "shared".
// Usernames, paths, ports and unit names are all derived by this program.
import { execFileSync } from "node:child_process";
import { realpathSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REF_RE = /^[us]-[0-9a-f]{10}$/; // exactly what the gateway generates; stricter than the gateway's own check
export const PORT_MIN = 18200;
export const PORT_MAX = 18999;

export interface Request { ref: string; kind: "personal" | "shared" }
export interface Layout { stateRoot: string; registryFile: string; secretsRoot: string; queueDir: string; gatewayUser: string; gatewayGroup: string }

export function defaultLayout(): Layout {
  const root = process.env.PT_ROOT ?? "/var/lib/paseo-together";
  return { stateRoot: join(root, "backends"), registryFile: join(root, "registry", "backends.json"), secretsRoot: join(root, "secrets"), queueDir: join(root, "provision-queue"), gatewayUser: "pt-gateway", gatewayGroup: "pt-gateway" };
}

/** Validate an untrusted queue file. Returns null for anything unexpected (it is then quarantined, never executed). */
export function parseRequest(fileName: string, raw: string): Request | null {
  const m = /^([us]-[0-9a-f]{10})\.json$/.exec(fileName);
  if (!m) return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.ref !== m[1] || !REF_RE.test(String(o.ref))) return null; // file name and body must agree
  if (o.kind !== "personal" && o.kind !== "shared") return null;
  if ((o.ref as string).startsWith("u-") !== (o.kind === "personal")) return null; // ref prefix must match kind
  return { ref: o.ref as string, kind: o.kind };
}

export function unixUserFor(ref: string): string {
  if (!REF_RE.test(ref)) throw new Error("bad ref");
  return `pt-${ref}`; // e.g. pt-u-1a2b3c4d5e (13 chars+)
}

export function allocatePort(used: Iterable<number>): number {
  const taken = new Set(used);
  for (let p = PORT_MIN; p <= PORT_MAX; p++) if (!taken.has(p)) return p;
  throw new Error("no free backend ports");
}

export type Action = { cmd: string; args: string[] };

/** The exact privileged account-creation command for a request (argv array, no shell). */
export function planProvision(req: Request, port: number, L: Layout): Action[] {
  void port; // port is recorded in the registry and the unit env file, not in the account command
  const user = unixUserFor(req.ref);
  const home = join(L.stateRoot, req.ref);
  return [
    { cmd: "useradd", args: ["--system", "--user-group", "--home-dir", home, "--create-home", "--shell", "/bin/bash", "--comment", `Paseo Together ${req.ref}`, user] },
    { cmd: "chmod", args: ["0700", home] },
    { cmd: "systemctl", args: ["enable", "--now", `paseo-together-backend@${req.ref}.service`] },
  ];
}

function registryRead(file: string): { backends: Record<string, { port: number }> } {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return { backends: {} }; }
}

export function run(L: Layout = defaultLayout(), dryRun = process.env.PT_DRY_RUN === "1"): void {
  if (!dryRun && process.getuid?.() !== 0) throw new Error("must run as root");
  for (const f of existsSync(L.queueDir) ? readdirSync(L.queueDir) : []) {
    if (f.startsWith(".")) continue;
    const path = join(L.queueDir, f);
    const req = parseRequest(f, (() => { try { return readFileSync(path, "utf8"); } catch { return ""; } })());
    if (!req) { console.error(`[provision] rejecting malformed request ${JSON.stringify(f.slice(0, 40))}`); if (!dryRun) renameSync(path, join(L.queueDir, `.rejected-${Date.now()}`)); continue; }
    const reg = registryRead(L.registryFile);
    if (reg.backends[req.ref]) { if (!dryRun) rmSync(path, { force: true }); continue; } // idempotent
    const port = allocatePort(Object.values(reg.backends).map((b) => b.port));
    const actions = planProvision(req, port, L);
    console.log(`[provision] ${req.ref} (${req.kind}) -> user ${unixUserFor(req.ref)}, port ${port}`);
    if (dryRun) { for (const a of actions) console.log("  would run:", a.cmd, a.args.join(" ")); continue; }
    const user = unixUserFor(req.ref);
    if (!userExists(user)) execFileSync(actions[0]!.cmd, actions[0]!.args);
    const home = join(L.stateRoot, req.ref);
    chmodSync(home, 0o700);
    // secrets dir: owned by the backend user, group = gateway, 0750 => only the backend user and the gateway can read the secret
    const sdir = join(L.secretsRoot, req.ref);
    mkdirSync(sdir, { recursive: true, mode: 0o750 });
    execFileSync("chown", [`${user}:${L.gatewayGroup}`, sdir]);
    chmodSync(sdir, 0o2750); // setgid: files the backend user creates here inherit group pt-gateway, so the gateway can read the secret
    // registry is root-owned, world-readable, written atomically; workers can never edit it
    reg.backends[req.ref] = { port };
    mkdirSync(join(L.registryFile, ".."), { recursive: true, mode: 0o755 });
    const tmp = `${L.registryFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(reg, null, 2), { mode: 0o644 });
    renameSync(tmp, L.registryFile);
    mkdirSync("/etc/paseo-together/backends", { recursive: true, mode: 0o755 });
    writeFileSync(join("/etc/paseo-together/backends", `${req.ref}.env`), `PT_REF=${req.ref}\nPT_PORT=${port}\n`, { mode: 0o644 });
    execFileSync("systemctl", ["enable", "--now", `paseo-together-backend@${req.ref}.service`]);
    rmSync(path, { force: true });
  }
}

function userExists(u: string): boolean {
  try { execFileSync("id", ["-u", u], { stdio: "ignore" }); return true; } catch { return false; }
}

// Compare REAL paths: systemd launches us via the /opt/paseo-together/current symlink (see gateway/src/server.ts).
const isMain = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  try { run(); } catch (e) { console.error("[provision] failed:", e instanceof Error ? e.message : e); process.exit(1); }
}
