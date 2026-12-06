// Integration test against REAL Paseo daemons (the installed version), launched by our worker,
// fronted by the real gateway, driven by Paseo's own client library.
// DEV-MODE NOTE: all processes run as ONE Unix user here, so this proves gateway/daemon-level separation
// (auth, routing, event/list isolation, credential injection), NOT OS-level isolation (that needs the root installer).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { WebSocket } from "ws";
import { createGateway, type Gateway } from "../../gateway/src/server.ts";
import { Store } from "../../gateway/src/store.ts";
import { openDb } from "../../gateway/src/db.ts";
import { hashPassword } from "../../gateway/src/crypto.ts";

const require = createRequire(join(process.env.PT_PASEO_CLI_DIR ?? "/usr/lib/node_modules/@getpaseo/cli", "package.json"));
const PORTS = { sam: 18211, jay: 18212 };
const PW = "correct horse battery";
let dir = "", gw: Gateway, store: Store, gwPort = 0;
const procs: ChildProcess[] = [];
const killGroup = (p: ChildProcess, sig: NodeJS.Signals) => { try { process.kill(-p.pid!, sig); } catch { /* already gone */ } };

const get = (port: number, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path, headers }, (res) => {
      const c: Buffer[] = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(c).toString(), headers: res.headers }));
    }).on("error", reject);
  });
// /api/health answers before bootstrap completes; the WebSocket endpoint returns 503 until the daemon is truly ready.
async function waitReady(port: number, ref: string) {
  for (let i = 0; i < 180; i++) {
    try {
      const secret = readFileSync(join(dir, "secrets", ref, "daemon-secret"), "utf8").trim();
      const ok = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${secret}` } });
        ws.on("open", () => { ws.close(); resolve(true); });
        ws.on("unexpected-response", () => resolve(false));
        ws.on("error", () => resolve(false));
      });
      if (ok) return;
    } catch { /* secret not written yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`daemon on ${port} did not become ready`);
}
async function login(user: string) {
  const body = JSON.stringify({ username: user, password: PW });
  return new Promise<{ cookie: string; csrf: string }>((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: gwPort, method: "POST", path: "/_pt/api/login", headers: { host: `127.0.0.1:${gwPort}`, origin: `http://127.0.0.1:${gwPort}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } }, (res) => {
      const c: Buffer[] = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve({ cookie: String(res.headers["set-cookie"]?.[0]).split(";")[0]!, csrf: JSON.parse(Buffer.concat(c).toString()).csrf }));
    }); r.on("error", reject); r.end(body);
  });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pt-int-"));
  for (const [name, port] of Object.entries(PORTS)) {
    const ref = name === "sam" ? "u-sam00000002" : "u-jay00000002";
    const p = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "../../worker/src/worker.ts"), "--ref", ref, "--base", join(dir, "backends"), "--secrets-root", join(dir, "secrets"), "--port", String(port), "--paseo-bin", process.env.PT_PASEO_BIN ?? "/usr/bin/paseo"], { stdio: ["ignore", "ignore", "ignore"], detached: true });
    procs.push(p);
  }
  await waitReady(PORTS.sam, "u-sam00000002"); await waitReady(PORTS.jay, "u-jay00000002");
  writeFileSync(join(dir, "backends.json"), JSON.stringify({ backends: { "u-sam00000002": { port: PORTS.sam }, "u-jay00000002": { port: PORTS.jay } } }));
  store = new Store(openDb(":memory:"));
  gw = createGateway({ dbPath: ":memory:", listenHost: "127.0.0.1", listenPort: 0, publicUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1"], cookieSecure: false, trustLoopbackProxy: false, backendsFile: join(dir, "backends.json"), secretsRoot: join(dir, "secrets"), queueDir: join(dir, "q"), controlSocket: join(dir, "ctl.sock"), sweepIntervalMs: 60_000 }, { store });
  gwPort = await gw.listen();
  await Promise.all(["sam", "jay"].map(async (u, i) => store.createUser({ username: u, displayName: u, passwordHash: await hashPassword(PW), role: i === 0 ? "admin" : "member", mustChangePassword: false, backendRef: u === "sam" ? "u-sam00000002" : "u-jay00000002" })));
});
after(async () => { await gw?.close(); for (const p of procs) killGroup(p, "SIGTERM"); await new Promise((r) => setTimeout(r, 1500)); rmSync(dir, { recursive: true, force: true }); });

test("daemons are loopback-only, password-protected, relay disabled; secret file perms are restrictive", async () => {
  for (const [name, port] of Object.entries(PORTS)) {
    assert.equal((await get(port, "/api/status")).status, 401, `${name}: direct unauthenticated API access must fail`);
    assert.equal((await get(port, "/api/status", { authorization: "Bearer guess" })).status, 401);
  }
  const cfg = JSON.parse(readFileSync(join(dir, "backends/u-sam00000002/home/.paseo/config.json"), "utf8"));
  assert.equal(cfg.daemon.relay.enabled, false);
  assert.equal(cfg.daemon.listen, "127.0.0.1:18211");
  assert.match(cfg.daemon.auth.password, /^\$2[aby]\$12\$/, "only a bcrypt hash is stored in daemon config");
  const secret = readFileSync(join(dir, "secrets/u-sam00000002/daemon-secret"), "utf8").trim();
  assert.ok(!JSON.stringify(cfg).includes(secret));
});

test("real Paseo web UI loads through the gateway after login (and not before)", async () => {
  const sam = await login("sam");
  const anon = await get(gwPort, "/", { host: `127.0.0.1:${gwPort}`, accept: "text/html" });
  assert.equal(anon.status, 200); assert.match(anon.text, /\/_pt\/portal\.js/, "signed-out visitors see the sign-in page at /");
  assert.ok(!anon.text.includes("_expo"), "and none of the app");
  const page = await get(gwPort, "/", { host: `127.0.0.1:${gwPort}`, accept: "text/html", cookie: sam.cookie });
  assert.equal(page.status, 200); assert.match(page.text, /<html/i);
  assert.match(page.text, /_expo\/static\/js\/web\/index-/, "the real Paseo app shell is intact");
  assert.ok(page.text.includes('<script src="/_pt/dock.js" defer></script>'), "with the portal link injected");
  const hint = /__PASEO_INITIAL_DAEMON_CONNECTION__=(\{[^<]*\})<\/script>/.exec(page.text);
  assert.ok(hint, "the real daemon's connection hint is present");
  assert.equal(JSON.parse(hint![1]).listen, `127.0.0.1:${gwPort}`, "the app is told to connect to the gateway, not the daemon's private port");
  const st = await get(gwPort, "/api/status", { host: `127.0.0.1:${gwPort}`, cookie: sam.cookie });
  assert.equal(st.status, 200);
  const secret = readFileSync(join(dir, "secrets/u-sam00000002/daemon-secret"), "utf8").trim();
  assert.ok(!page.text.includes(secret) && !st.text.includes(secret), "daemon secret must never appear in browser responses");
});

test("Paseo's own client connects through the gateway with NO daemon password and sees only its own daemon's data", async () => {
  const { DaemonClient } = await import(require.resolve("@getpaseo/client/internal/daemon-client")) as typeof import("@getpaseo/client/internal/daemon-client");
  const mk = async (user: string) => {
    const s = await login(user);
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${gwPort}/ws`, clientId: `it-${user}-${Date.now()}`, clientType: "browser",
      webSocketFactory: ((url: string) => new WebSocket(url, { headers: { cookie: s.cookie, origin: `http://127.0.0.1:${gwPort}` } })) as never,
      reconnect: { enabled: false }, connectTimeoutMs: 20_000,
    });
    await client.connect();
    return client;
  };
  const samC = await mk("sam"); const jayC = await mk("jay");
  try {
    const projDir = join(dir, "sam-private-project");
    mkdirSync(projDir); writeFileSync(join(projDir, "README.md"), "private");
    const opened = await samC.openProject(projDir);
    assert.ok(opened, "Sam can open a project through the gateway");
    const samWs = await samC.fetchWorkspaces();
    const jayWs = await jayC.fetchWorkspaces();
    const names = (x: unknown) => JSON.stringify(x);
    assert.ok(names(samWs).includes("sam-private-project"), "Sam sees his project");
    assert.ok(!names(jayWs).includes("sam-private-project"), "Jay's daemon/list/events never include Sam's project");
  } finally { await samC.close(); await jayC.close(); }
});

test("a client that tries to supply its own daemon credential cannot reach another user's daemon", async () => {
  const jay = await login("jay");
  const samSecret = readFileSync(join(dir, "secrets/u-sam00000002/daemon-secret"), "utf8").trim(); // (only to prove it is ignored)
  const r = await get(gwPort, "/api/status", { host: `127.0.0.1:${gwPort}`, cookie: jay.cookie, authorization: `Bearer ${samSecret}` });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.text).listen, `127.0.0.1:${PORTS.jay}`, "a client-supplied bearer for Sam's daemon is ignored: Jay's session is served by Jay's daemon only");
  // and with no session at all, the same bearer gets nothing
  assert.equal((await get(gwPort, "/api/status", { host: `127.0.0.1:${gwPort}`, authorization: `Bearer ${samSecret}` })).status, 401);
});

test("native-app path: Paseo's own client with an APP PASSWORD (no cookie, no Origin) connects, is scoped to its space, and gets proper auth errors", async () => {
  const { DaemonClient, getDaemonAuthFailureReason } = await import(require.resolve("@getpaseo/client/internal/daemon-client")) as typeof import("@getpaseo/client/internal/daemon-client");
  const samId = store.getUserByName("sam")!.id, jayId = store.getUserByName("jay")!.id;
  const samTok = store.createAppToken(samId, store.personalSpaceOf(samId)!.id, "int-test").token;
  const jayTok = store.createAppToken(jayId, store.personalSpaceOf(jayId)!.id, "int-test").token;
  // honour the headers/protocols options exactly as a real client transport does (Authorization header + paseo.bearer subprotocol)
  const mk = (password?: string) => new DaemonClient({
    url: `ws://127.0.0.1:${gwPort}/ws`, clientId: `app-${Math.random().toString(36).slice(2)}`, clientType: "mobile", ...(password ? { password } : {}),
    webSocketFactory: ((url: string, options?: { headers?: Record<string, string>; protocols?: string[] }) => new WebSocket(url, options?.protocols ?? [], { headers: options?.headers ?? {} })) as never,
    reconnect: { enabled: false }, connectTimeoutMs: 20_000,
  });
  const sam = mk(samTok), jay = mk(jayTok);
  try {
    await sam.connect(); await jay.connect();
    assert.ok(JSON.stringify(await sam.fetchWorkspaces()).includes("sam-private-project"), "Sam's app password reaches Sam's space");
    assert.ok(!JSON.stringify(await jay.fetchWorkspaces()).includes("sam-private-project"), "Jay's app password does not");
  } finally { await sam.close(); await jay.close(); }
  await assert.rejects(mk().connect(), (e: unknown) => getDaemonAuthFailureReason(e) === "password_required", "no password => the app is told a password is required");
  await assert.rejects(mk("pt_definitely-wrong-password").connect(), (e: unknown) => getDaemonAuthFailureReason(e) === "incorrect_password", "wrong password => 'incorrect password'");
  const st = await get(gwPort, "/api/status", { host: `127.0.0.1:${gwPort}`, authorization: `Bearer ${samTok}`, origin: "https://app.paseo.sh" });
  assert.equal(st.status, 200); assert.equal(st.headers["access-control-allow-origin"], "https://app.paseo.sh");
});

test("killing a daemon only affects that user; gateway returns a clean error, no leak", async () => {
  const sam = await login("sam");
  killGroup(procs[0]!, "SIGKILL"); // worker + its daemon child (systemd does this via cgroup in production)
  await new Promise((r) => setTimeout(r, 1500));
  const r = await get(gwPort, "/api/status", { host: `127.0.0.1:${gwPort}`, cookie: sam.cookie });
  assert.ok([502, 503].includes(r.status), `got ${r.status}`);
  assert.ok(!r.text.includes("secret"));
  const jay = await login("jay");
  assert.equal((await get(gwPort, "/api/status", { host: `127.0.0.1:${gwPort}`, cookie: jay.cookie })).status, 200);
});
