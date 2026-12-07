// Team mode against a REAL Paseo daemon and Paseo's own client library: one shared Paseo, each account sees only its projects.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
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
const PORT = 18251, REF = "u-team000001", PW = "correct horse battery";
let dir = "", gw: Gateway, store: Store, port = 0, daemon: ChildProcess, DaemonClient: any;
const clients: any[] = [];
const ids: Record<string, number> = {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean | Promise<boolean>, ms = 20_000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error("timed out"); await sleep(100); } };

function call(method: string, path: string, o: { cookie?: string; csrf?: string; body?: unknown } = {}) {
  return new Promise<{ status: number; json: any; text: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const r = http.request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, ...(method === "GET" && !path.startsWith("/_pt") ? { accept: "text/html" } : {}), ...(data ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) } : {}), ...(o.cookie ? { cookie: o.cookie } : {}), ...(o.csrf ? { "x-pt-csrf": o.csrf } : {}) } }, (res) => {
      const c: Buffer[] = []; res.on("data", (d) => c.push(d)); res.on("end", () => { const text = Buffer.concat(c).toString(); let json: any = {}; try { json = JSON.parse(text); } catch { /* html */ } resolve({ status: res.statusCode ?? 0, json, text, headers: res.headers }); });
    }); r.on("error", reject); r.end(data);
  });
}
async function login(u: string) {
  const r = await call("POST", "/_pt/api/login", { body: { username: u, password: PW } });
  if (r.status !== 200) throw new Error("login failed " + r.status + " " + r.text.slice(0, 200));
  return { cookie: String(r.headers["set-cookie"]?.[0]).split(";")[0]!, csrf: r.json.csrf as string };
}
/** A browser-like Paseo client signed in to the gateway as one person (sends NO daemon password). */
async function paseo(session: { cookie: string }) {
  const updates: any[] = [];
  const c = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`, clientId: "c-" + Math.random().toString(36).slice(2), clientType: "browser", reconnect: { enabled: false },
    webSocketFactory: (url: string, o: any) => { const s = new WebSocket(url, o?.protocols, { headers: { cookie: session.cookie, origin: `http://127.0.0.1:${port}` } }); s.on("message", (d, bin) => { if (!bin) { const f = JSON.parse(d.toString()); if (f.type === "session") updates.push(f.message); } }); return s; },
  });
  await c.connect();
  clients.push(c);
  const roots = async () => (await c.listProjects()).projects.map((p: any) => p.projectRootPath).sort();
  const workspaces = async () => (await c.fetchWorkspaces()).entries.map((w: any) => w.projectRootPath).sort();
  const agents = async () => (await c.fetchAgents()).entries.map((e: any) => e.agent.id);
  const history = async () => (await c.fetchAgentHistory({})).entries.map((e: any) => e.agent.id);
  return { c, updates, roots, workspaces, agents, history };
}

before(async () => {
  ({ DaemonClient } = await import(require.resolve("@getpaseo/client/internal/daemon-client")));
  dir = mkdtempSync(join(tmpdir(), "pt-team-"));
  for (const p of ["alpha", "beta"]) mkdirSync(join(dir, p));
  daemon = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "../../worker/src/worker.ts"), "--ref", REF, "--base", join(dir, "backends"), "--secrets-root", join(dir, "secrets"), "--port", String(PORT)], { stdio: "ignore", detached: true });
  const cred = join(dir, "backends", REF, "home", ".paseo", "local-credential");
  await until(async () => { try { readFileSync(cred); return await new Promise<boolean>((r) => { const s = new WebSocket(`ws://127.0.0.1:${PORT}/ws`); s.on("open", () => { s.close(); r(true); }); s.on("error", () => r(false)); }); } catch { return false; } }, 90_000);
  store = new Store(openDb(":memory:"));
  gw = createGateway({ dbPath: ":memory:", listenHost: "127.0.0.1", listenPort: 0, publicUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1"], cookieSecure: false, trustLoopbackProxy: false, backendsFile: join(dir, "none.json"), secretsRoot: join(dir, "secrets"), controlSocket: join(dir, "c.sock"), queueDir: join(dir, "q"), teamUrl: `http://127.0.0.1:${PORT}`, teamCredentialFile: cred, sweepIntervalMs: 200 }, { store });
  port = await gw.listen();
  for (const [u, role] of [["sam", "admin"], ["jay", "member"]] as const) ids[u] = store.createUser({ username: u, displayName: u, passwordHash: await hashPassword(PW), role, mustChangePassword: false, backendRef: `u-${u}0000000` }).user.id;
});
after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await gw?.close();
  try { process.kill(-daemon.pid!, "SIGTERM"); } catch { /* gone */ }
  await sleep(1500);
  rmSync(dir, { recursive: true, force: true });
});

test("the shared Paseo's web UI loads through the gateway for a signed-in person, with the share tab", async () => {
  const sam = await login("sam");
  const page = await call("GET", "/", { cookie: sam.cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /\/_pt\/dock\.js/);
  assert.match(page.text, new RegExp(`"listen":"127\\.0\\.0\\.1:${port}"`));
});

test("one Paseo, per-account projects: hidden by default, own projects are yours, sharing grants and revokes", async () => {
  const samS = await login("sam"), jayS = await login("jay");
  const sam = await paseo(samS), jay = await paseo(jayS);
  const alpha = join(dir, "alpha"), beta = join(dir, "beta");
  await sam.c.fetchAgents({ subscribe: {} }); await sam.c.fetchWorkspaces({ subscribe: {} });
  await jay.c.fetchAgents({ subscribe: {} }); await jay.c.fetchWorkspaces({ subscribe: {} });

  // Sam makes a project and a chat in it
  const opened = await sam.c.openProject(alpha);
  const ws = opened.workspace.id as string;
  const chat = await sam.c.createAgent({ provider: "claude", cwd: alpha, workspaceId: ws });
  const chatId = chat.id as string;
  await sleep(1000);
  assert.deepEqual(await sam.roots(), [alpha]);
  assert.deepEqual(await sam.agents(), [chatId]);

  // Jay sees none of it: not listed, not in history, not pushed
  const jay2 = await paseo(jayS);
  assert.deepEqual(await jay2.roots(), []);
  assert.deepEqual(await jay2.workspaces(), []);
  assert.deepEqual(await jay2.agents(), []);
  assert.deepEqual(await jay2.history(), []);
  assert.ok(!JSON.stringify(jay.updates).includes(chatId) && !JSON.stringify(jay.updates).includes("alpha"), "no live updates about someone else's project reach Jay");
  // ...and cannot type into it even with the id
  await assert.rejects(jay2.c.sendAgentMessage(chatId, "hello"), /not shared/);
  await assert.rejects(jay2.c.openProject(alpha), /someone else|not shared/);

  // Jay's own project is Jay's, and does not show up for Sam
  await jay.c.openProject(beta);
  await sleep(800);
  assert.deepEqual(await jay.roots(), [beta]);
  assert.deepEqual(await jay.workspaces(), [beta]);
  assert.deepEqual(await sam.roots(), [alpha]);
  assert.deepEqual(store.projectMembers(beta), [ids.jay]);

  // Sam shares alpha with Jay: Jay's connection is refreshed and then sees the project and the chat
  const share = await call("GET", `/_pt/api/team?workspace=${ws}`, { cookie: samS.cookie });
  assert.equal(share.json.current, alpha);
  assert.deepEqual(share.json.projects.map((p: any) => p.root), [alpha]);
  const peek = await call("GET", "/_pt/api/team", { cookie: jayS.cookie });
  assert.deepEqual(peek.json.projects.map((p: any) => p.root), [beta]);
  assert.equal((await call("POST", "/_pt/api/team/share", { ...jayS, body: { root: alpha, userIds: [ids.jay] } })).status, 404, "you cannot share a project you do not have");
  assert.equal((await call("POST", "/_pt/api/team/share", { ...samS, body: { root: alpha, userIds: [ids.sam, ids.jay] } })).status, 200);
  const jay3 = await paseo(jayS);
  assert.deepEqual(await jay3.roots(), [alpha, beta]);
  assert.deepEqual(await jay3.agents(), [chatId]);
  assert.deepEqual(await jay3.history(), [chatId]);

  assert.equal((await call("POST", "/_pt/api/team/share", { ...jayS, body: { root: alpha, userIds: [ids.jay] } })).status, 403, "Jay cannot remove Sam from Sam's project");

  // a phone / desktop app signed in with Jay's app password gets Jay's view
  const spaces = (await call("GET", "/_pt/api/me", { cookie: jayS.cookie })).json.spaces;
  const token = (await call("POST", "/_pt/api/app-tokens", { ...jayS, body: { spaceId: spaces[0].id, label: "phone" } })).json.token as string;
  const app = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, clientId: "jay-phone", clientType: "mobile", password: token, reconnect: { enabled: false }, webSocketFactory: (u: string, o: any) => new WebSocket(u, o?.protocols, { headers: o?.headers }) });
  await app.connect(); clients.push(app);
  assert.deepEqual((await app.listProjects()).projects.map((p: any) => p.projectRootPath).sort(), [alpha, beta]);

  // taking it back hides it again
  assert.equal((await call("POST", "/_pt/api/team/share", { ...samS, body: { root: alpha, userIds: [ids.sam] } })).status, 200);
  const jay4 = await paseo(jayS);
  assert.deepEqual(await jay4.roots(), [beta]);
  assert.deepEqual(await jay4.agents(), []);
});

test("signing out cuts the stream; signed-out visitors cannot connect", async () => {
  const s = await login("jay");
  const jay = await paseo(s);
  await call("POST", "/_pt/api/logout", { ...s, body: {} });
  await until(() => !jay.c.isConnected, 5000);
  await assert.rejects(paseo({ cookie: "pt_session=nope" }));
});
