// Real WorkerHub (gateway) <-> real worker control client, with a fake `paseo` (sleep) and a fake `gh` keyed on GH_CONFIG_DIR.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerHub } from "../../gateway/src/workerctl.ts";

let dir = "", hub: WorkerHub;
const procs: ChildProcess[] = [];
const secrets: Record<string, string> = {};
const killGroup = (p: ChildProcess) => { try { process.kill(-p.pid!, "SIGTERM"); } catch { /* gone */ } };
const REFS = ["u-0123456789", "u-abcdef0123"];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pt-ctl-"));
  writeFileSync(join(dir, "fake-paseo"), "#!/bin/bash\nexec sleep 600\n"); chmodSync(join(dir, "fake-paseo"), 0o755);
  writeFileSync(join(dir, "fake-gh"), `#!/bin/bash
f="$GH_CONFIG_DIR/login"
case "$1 $2" in
  "api user") [ -f "$f" ] && cat "$f" || exit 1 ;;
  "auth logout") rm -f "$f" ;;
  *) exit 2 ;;
esac
`); chmodSync(join(dir, "fake-gh"), 0o755);
  // like the production gateway: read the backend secret from its file at authentication time
  hub = new WorkerHub(join(dir, "ctl.sock"), (ref) => { try { return readFileSync(join(dir, "secrets", ref, "daemon-secret"), "utf8").trim(); } catch { return null; } });
  await hub.listen();
  for (const [i, ref] of REFS.entries()) {
    const home = join(dir, "backends", ref, "home");
    mkdirSync(join(home, ".config/gh"), { recursive: true });
    writeFileSync(join(home, ".config/gh/login"), ref === REFS[0] ? "sam-gh\n" : "jay-gh\n");
    const p = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "../../worker/src/worker.ts"), "--ref", ref, "--base", join(dir, "backends"), "--secrets-root", join(dir, "secrets"), "--port", String(18240 + i), "--paseo-bin", join(dir, "fake-paseo"), "--control", join(dir, "ctl.sock")], { detached: true, stdio: ["ignore", "ignore", openSync(join(dir, `worker-${i}.log`), "a")], env: { ...process.env, PT_GH_BIN: join(dir, "fake-gh") } });
    procs.push(p);
  }
  for (let i = 0; i < 300 && !(hub.isConnected(REFS[0]!) && hub.isConnected(REFS[1]!)); i++) await new Promise((r) => setTimeout(r, 200));
  for (const ref of REFS) if (existsSync(join(dir, "secrets", ref, "daemon-secret"))) secrets[ref] = readFileSync(join(dir, "secrets", ref, "daemon-secret"), "utf8").trim();
});
after(() => {
  for (const p of procs) killGroup(p); hub?.close();
  if (process.env.PT_DEBUG_KEEP) for (const i of [0, 1]) try { console.log(`--- worker-${i}.log\n` + readFileSync(join(dir, `worker-${i}.log`), "utf8")); } catch { /* none */ }
  rmSync(dir, { recursive: true, force: true });
});

test("workers authenticate to the hub by HMAC proof with their own daemon secret", () => {
  assert.ok(hub.isConnected(REFS[0]!) && hub.isConnected(REFS[1]!));
});

test("GitHub status is per-backend and logout of one does not affect the other (full path hub → worker → gh)", async () => {
  assert.deepEqual(await hub.call(REFS[0]!, { op: "gh.status" }), { connected: true, login: "sam-gh", host: "github.com", pending: null });
  assert.equal((await hub.call(REFS[1]!, { op: "gh.status" })).login, "jay-gh");
  await hub.call(REFS[0]!, { op: "gh.logout" });
  assert.equal((await hub.call(REFS[0]!, { op: "gh.status" })).connected, false);
  assert.equal((await hub.call(REFS[1]!, { op: "gh.status" })).login, "jay-gh");
});

test("unknown operations and invalid git identities are refused by the worker", async () => {
  assert.deepEqual(await hub.call(REFS[1]!, { op: "rm -rf /" }), { error: "unknown op" });
  assert.equal((await hub.call(REFS[1]!, { op: "git.identity", name: "x\ny", email: "a@b" })).error, "failed");
});

const rawConnect = (nonceHandler: (nonce: string, s: net.Socket) => void) => new Promise<"closed" | "ready">((resolve) => {
  const s = net.createConnection(join(dir, "ctl.sock"));
  let buf = "";
  s.on("data", (d) => { buf += d.toString(); for (const line of buf.split("\n").filter(Boolean)) { const m = JSON.parse(line); if (m.t === "challenge") nonceHandler(m.nonce, s); if (m.t === "ready") { s.destroy(); resolve("ready"); } } buf = ""; });
  s.on("close", () => resolve("closed")); s.on("error", () => resolve("closed"));
});

test("an impostor cannot register as a backend: wrong secret, another backend's secret, unknown ref, garbage", async () => {
  assert.equal(await rawConnect((n, s) => s.write(JSON.stringify({ ref: REFS[0], proof: createHmac("sha256", "guess").update(n).digest("hex") }) + "\n")), "closed");
  // Jay's secret cannot be used to claim Sam's identity
  assert.equal(await rawConnect((n, s) => s.write(JSON.stringify({ ref: REFS[0], proof: createHmac("sha256", secrets[REFS[1]!]!).update(n).digest("hex") }) + "\n")), "closed");
  assert.equal(await rawConnect((n, s) => s.write(JSON.stringify({ ref: "u-ffffffffff", proof: "00" }) + "\n")), "closed");
  assert.equal(await rawConnect((_n, s) => s.write("not json\n")), "closed");
  assert.equal(await rawConnect((_n, s) => s.write(JSON.stringify({ ref: "../../etc", proof: "" }) + "\n")), "closed");
  assert.ok(hub.isConnected(REFS[0]!), "legit worker unaffected");
});
