import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { createGateway, type Gateway } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { openDb } from "../src/db.ts";
import { hashPassword } from "../src/crypto.ts";

// ---- fake backend daemons: record what they receive; echo over WS ----
interface Seen { headers: http.IncomingHttpHeaders; url: string }
function fakeBackend(secret: string, label: string) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ headers: req.headers, url: req.url ?? "" });
    if (req.headers.authorization !== `Bearer ${secret}`) { res.writeHead(401); return void res.end("{}"); }
    res.setHeader("set-cookie", "leak=1");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ backend: label }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, sock, head) => {
    seen.push({ headers: req.headers, url: req.url ?? "" });
    if (req.headers.authorization !== `Bearer ${secret}`) { sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, (ws) => ws.on("message", (d, bin) => ws.send(`${label}:${d.toString()}`, { binary: false })));
  });
  return { server, seen };
}
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as { port: number }).port)));

let dir: string, gw: Gateway, port: number, store: Store;
let samBackend: ReturnType<typeof fakeBackend>, jayBackend: ReturnType<typeof fakeBackend>, teamBackend: ReturnType<typeof fakeBackend>;
const ids: Record<string, number> = {};

async function call(method: string, path: string, opts: { cookie?: string; csrf?: string; body?: unknown; origin?: string | null; headers?: Record<string, string>; host?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any; text: string }>((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host: opts.host ?? `127.0.0.1:${port}`, ...(opts.headers ?? {}) };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.csrf) headers["x-pt-csrf"] = opts.csrf;
    if (opts.origin !== null) headers.origin = opts.origin ?? `http://127.0.0.1:${port}`;
    if (payload !== undefined) { headers["content-type"] = "application/json"; headers["content-length"] = String(Buffer.byteLength(payload)); }
    const r = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const text = Buffer.concat(chunks).toString(); let json: any = null; try { json = JSON.parse(text); } catch { /* html */ } resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text }); });
    });
    r.on("error", reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}
async function login(username: string, password: string) {
  const r = await call("POST", "/_pt/api/login", { body: { username, password } });
  const cookie = (r.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
  return { r, cookie, csrf: r.json?.csrf as string };
}
const PW = "correct horse battery";
function openWs(cookie: string, origin: string | null = `http://127.0.0.1:${port}`) {
  return new Promise<{ ws: WebSocket; closed: Promise<number> }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie, ...(origin ? { origin } : {}) } });
    const closed = new Promise<number>((r) => ws.on("close", (c) => r(c)));
    ws.on("open", () => resolve({ ws, closed }));
    ws.on("error", reject);
    ws.on("unexpected-response", (_q, res) => reject(Object.assign(new Error("rejected"), { status: res.statusCode })));
  });
}
const echo = (ws: WebSocket, msg: string) => new Promise<string>((r) => { ws.once("message", (d) => r(d.toString())); ws.send(msg); });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "ptgw-"));
  samBackend = fakeBackend("sam-secret", "SAM"); jayBackend = fakeBackend("jay-secret", "JAY"); teamBackend = fakeBackend("team-secret", "TEAM");
  const ports = { sam: await listen(samBackend.server), jay: await listen(jayBackend.server), team: await listen(teamBackend.server) };
  mkdirSync(join(dir, "secrets"));
  for (const [ref, sec] of [["u-sam00000001", "sam-secret"], ["u-jay00000001", "jay-secret"], ["s-team0000001", "team-secret"]] as const) {
    mkdirSync(join(dir, "secrets", ref)); writeFileSync(join(dir, "secrets", ref, "daemon-secret"), sec + "\n");
  }
  writeFileSync(join(dir, "backends.json"), JSON.stringify({ backends: { "u-sam00000001": { port: ports.sam }, "u-jay00000001": { port: ports.jay }, "s-team0000001": { port: ports.team } } }));
  store = new Store(openDb(":memory:"));
  gw = createGateway({ dbPath: ":memory:", listenHost: "127.0.0.1", listenPort: 0, publicUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1", "localhost"], cookieSecure: false, trustLoopbackProxy: false, backendsFile: join(dir, "backends.json"), secretsRoot: join(dir, "secrets"), queueDir: join(dir, "queue"), controlSocket: join(dir, "ctl.sock"), sweepIntervalMs: 60_000 }, { store });
  port = await gw.listen();
  const sam = store.createUser({ username: "sam", displayName: "Sam", passwordHash: await hashPassword(PW), role: "admin", mustChangePassword: false, backendRef: "u-sam00000001" });
  const jay = store.createUser({ username: "jay", displayName: "Jay", passwordHash: await hashPassword(PW), role: "member", mustChangePassword: false, backendRef: "u-jay00000001" });
  ids.sam = sam.user.id; ids.jay = jay.user.id; ids.samSpace = sam.space.id; ids.jaySpace = jay.space.id;
});
after(async () => { await gw.close(); for (const b of [samBackend, jayBackend, teamBackend]) b.server.close(); rmSync(dir, { recursive: true, force: true }); });

test("login: wrong password and unknown user get the same generic error; no cookie", async () => {
  const bad = await login("sam", "wrong password!!");
  const unknown = await login("nobody", "wrong password!!");
  assert.equal(bad.r.status, 401); assert.equal(unknown.r.status, 401);
  assert.deepEqual(bad.r.json, unknown.r.json);
  assert.equal(bad.r.headers["set-cookie"], undefined);
});

test("login sets HttpOnly SameSite cookie; response never contains password/hash/token", async () => {
  const { r, cookie } = await login("sam", PW);
  assert.equal(r.status, 200);
  const sc = String(r.headers["set-cookie"]);
  assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Lax/);
  assert.ok(!JSON.stringify(r.json).includes("scrypt")); assert.ok(!r.text.includes(cookie.split("=")[1]!));
});

test("cross-origin login and unknown Host are rejected", async () => {
  assert.equal((await call("POST", "/_pt/api/login", { body: { username: "sam", password: PW }, origin: "http://evil.example" })).status, 403);
  assert.equal((await call("POST", "/_pt/api/login", { body: { username: "sam", password: PW }, origin: null })).status, 403);
  assert.equal((await call("GET", "/_pt/", { host: "evil.example" })).status, 421);
});

test("CSRF: state-changing API requires the session's token and same-origin", async () => {
  const { cookie, csrf } = await login("sam", PW);
  assert.equal((await call("POST", "/_pt/api/spaces", { cookie, body: { name: "x" } })).status, 403, "no csrf header");
  assert.equal((await call("POST", "/_pt/api/spaces", { cookie, csrf: "wrong", body: { name: "x" } })).status, 403);
  assert.equal((await call("POST", "/_pt/api/spaces", { cookie, csrf, body: { name: "x" }, origin: "http://evil.example" })).status, 403);
  assert.equal((await call("POST", "/_pt/api/sessions/revoke-others", { cookie, csrf, body: {} })).status, 200);
});

test("two independent concurrent sessions; logout invalidates only that session", async () => {
  const a = await login("sam", PW); const b = await login("sam", PW);
  assert.notEqual(a.cookie, b.cookie);
  assert.equal((await call("GET", "/_pt/api/me", { cookie: a.cookie })).status, 200);
  assert.equal((await call("GET", "/_pt/api/me", { cookie: b.cookie })).status, 200);
  assert.equal((await call("POST", "/_pt/api/logout", { cookie: a.cookie, csrf: a.csrf, body: {} })).status, 200);
  assert.equal((await call("GET", "/_pt/api/me", { cookie: a.cookie })).status, 401);
  assert.equal((await call("GET", "/_pt/api/me", { cookie: b.cookie })).status, 200);
});

test("private by default: each user's proxy reaches only their own backend, with the secret injected and client credentials stripped", async () => {
  const sam = await login("sam", PW); const jay = await login("jay", PW);
  samBackend.seen.length = 0;
  const r1 = await call("GET", "/api/status", { cookie: sam.cookie, headers: { authorization: "Bearer attacker", "x-forwarded-for": "6.6.6.6", "x-paseo-principal": "owner" } });
  assert.equal(r1.status, 200); assert.equal(r1.json.backend, "SAM");
  assert.equal(r1.headers["set-cookie"], undefined, "backend Set-Cookie must not reach the browser");
  const seen = samBackend.seen.at(-1)!;
  assert.equal(seen.headers.authorization, "Bearer sam-secret");
  assert.equal(seen.headers.cookie, undefined); assert.equal(seen.headers["x-forwarded-for"], undefined); assert.equal(seen.headers["x-paseo-principal"], undefined);
  assert.equal((await call("GET", "/api/status", { cookie: jay.cookie })).json.backend, "JAY");
  assert.equal((await call("GET", "/api/status")).status, 401, "anonymous");
});

test("Jay cannot open, list, inspect or share Sam's personal space by id", async () => {
  const jay = await login("jay", PW);
  const me = await call("GET", "/_pt/api/me", { cookie: jay.cookie });
  assert.deepEqual(me.json.spaces.map((s: any) => s.id), [ids.jaySpace]);
  for (const [m, p, body] of [["POST", "/_pt/api/spaces/open", { spaceId: ids.samSpace }], ["GET", `/_pt/api/spaces/${ids.samSpace}/members`, undefined], ["POST", `/_pt/api/spaces/${ids.samSpace}/members`, { username: "jay", role: "owner" }], ["POST", `/_pt/api/spaces/${ids.samSpace}/archive`, {}]] as const) {
    const r = await call(m, p, { cookie: jay.cookie, csrf: jay.csrf, body });
    assert.equal(r.status, 404, `${m} ${p}`);
  }
  assert.equal((await call("GET", "/api/status", { cookie: jay.cookie })).json.backend, "JAY");
});

test("admin has management rights but no implicit access to a member's space", async () => {
  const sam = await login("sam", PW);
  assert.equal((await call("POST", "/_pt/api/spaces/open", { cookie: sam.cookie, csrf: sam.csrf, body: { spaceId: ids.jaySpace } })).status, 404);
  assert.equal((await call("GET", "/_pt/api/admin/users", { cookie: sam.cookie })).status, 200);
  const jay = await login("jay", PW);
  assert.equal((await call("GET", "/_pt/api/admin/users", { cookie: jay.cookie })).status, 403, "non-admin");
  assert.equal((await call("POST", "/_pt/api/admin/users", { cookie: jay.cookie, csrf: jay.csrf, body: { username: "mal", password: PW + "1" } })).status, 403);
});

test("share → invitee can use; unshare → access, stale routes and live streams are cut immediately", async () => {
  const sam = await login("sam", PW); const jay = await login("jay", PW);
  const created = await call("POST", "/_pt/api/spaces", { cookie: sam.cookie, csrf: sam.csrf, body: { name: "Sam & Jay" } });
  assert.equal(created.status, 201);
  const teamId = created.json.id as number;
  // point the freshly created space at the pre-provisioned fake backend (stands in for the provisioner)
  store.db.prepare("UPDATE spaces SET backend_ref = 's-team0000001' WHERE id = ?").run(teamId);
  // before sharing: Jay can't see or open it
  assert.ok(!(await call("GET", "/_pt/api/me", { cookie: jay.cookie })).json.spaces.some((s: any) => s.id === teamId));
  assert.equal((await call("POST", "/_pt/api/spaces/open", { cookie: jay.cookie, csrf: jay.csrf, body: { spaceId: teamId } })).status, 404);
  // share with Jay as editor; an editor can use the space but cannot share onward (honest 403, not a hidden 404)
  assert.equal((await call("POST", `/_pt/api/spaces/${teamId}/members`, { cookie: sam.cookie, csrf: sam.csrf, body: { username: "jay", role: "editor" } })).status, 200);
  assert.equal((await call("POST", `/_pt/api/spaces/${teamId}/members`, { cookie: jay.cookie, csrf: jay.csrf, body: { username: "sam", role: "owner" } })).status, 403);
  assert.equal((await call("DELETE", `/_pt/api/spaces/${teamId}/members/${ids.sam}`, { cookie: jay.cookie, csrf: jay.csrf })).status, 403);
  // Jay opens it and uses it, including a live WebSocket
  assert.equal((await call("POST", "/_pt/api/spaces/open", { cookie: jay.cookie, csrf: jay.csrf, body: { spaceId: teamId } })).status, 200);
  assert.equal((await call("GET", "/api/status", { cookie: jay.cookie })).json.backend, "TEAM");
  const live = await openWs(jay.cookie);
  assert.equal(await echo(live.ws, "hi"), "TEAM:hi");
  // Sam unshares → live stream closes promptly, stale route is denied, Jay falls back to his private space
  assert.equal((await call("DELETE", `/_pt/api/spaces/${teamId}/members/${ids.jay}`, { cookie: sam.cookie, csrf: sam.csrf })).status, 200);
  const outcome = await Promise.race([live.closed.then(() => "closed"), new Promise((r) => setTimeout(() => r("still-open"), 2000))]);
  assert.equal(outcome, "closed", "live stream must be cut on unshare");
  assert.equal((await call("POST", "/_pt/api/spaces/open", { cookie: jay.cookie, csrf: jay.csrf, body: { spaceId: teamId } })).status, 404);
  assert.equal((await call("GET", "/api/status", { cookie: jay.cookie })).json.backend, "JAY", "falls back to his private space, never the revoked one");
  const again = await openWs(jay.cookie);
  assert.equal(await echo(again.ws, "x"), "JAY:x");
  again.ws.close();
  // last owner cannot be removed
  assert.equal((await call("DELETE", `/_pt/api/spaces/${teamId}/members/${ids.sam}`, { cookie: sam.cookie, csrf: sam.csrf })).status, 409);
});

test("WebSocket: requires session + same-origin; bearer subprotocol from the client is never forwarded", async () => {
  await assert.rejects(openWs("", `http://127.0.0.1:${port}`), (e: any) => e.status === 401);
  const sam = await login("sam", PW);
  await assert.rejects(openWs(sam.cookie, "http://evil.example"), (e: any) => e.status === 403);
  await assert.rejects(openWs(sam.cookie, null), (e: any) => e.status === 403);
  samBackend.seen.length = 0;
  const ok = await openWs(sam.cookie);
  assert.equal(await echo(ok.ws, "ping"), "SAM:ping");
  assert.equal(samBackend.seen.at(-1)!.headers.authorization, "Bearer sam-secret");
  assert.equal(samBackend.seen.at(-1)!.headers.cookie, undefined);
  ok.ws.close();
});

test("revoked session / disabled user: live streams are closed by the sweeper even for out-of-process changes", async () => {
  const jay = await login("jay", PW);
  const live = await openWs(jay.cookie);
  assert.equal(await echo(live.ws, "a"), "JAY:a");
  store.db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ?").run(Date.now(), ids.jay); // simulate CLI/DB-side revocation
  assert.ok(gw.sweep() >= 1);
  await live.closed;
  assert.equal((await call("GET", "/_pt/api/me", { cookie: jay.cookie })).status, 401);
});

test("session expiry (absolute and idle)", async () => {
  const jay = await login("jay", PW);
  store.db.prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?").run(Date.now() - 1, ids.jay);
  assert.equal((await call("GET", "/_pt/api/me", { cookie: jay.cookie })).status, 401);
  const jay2 = await login("jay", PW);
  store.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(Date.now() - 8 * 24 * 3600 * 1000, ids.jay);
  assert.equal((await call("GET", "/_pt/api/me", { cookie: jay2.cookie })).status, 401);
});

test("password change revokes other sessions; disabled user cannot log in and loses sessions", async () => {
  const a = await login("jay", PW); const b = await login("jay", PW);
  const ch = await call("POST", "/_pt/api/password", { cookie: a.cookie, csrf: a.csrf, body: { current: PW, next: "a brand new passphrase" } });
  assert.equal(ch.status, 200); assert.equal(ch.json.revokedOtherSessions >= 1, true);
  assert.equal((await call("GET", "/_pt/api/me", { cookie: b.cookie })).status, 401);
  assert.equal((await login("jay", PW)).r.status, 401);
  const sam = await login("sam", PW);
  const jaySess = await login("jay", "a brand new passphrase");
  assert.equal((await call("POST", `/_pt/api/admin/users/${ids.jay}/disable`, { cookie: sam.cookie, csrf: sam.csrf, body: {} })).status, 200);
  assert.equal((await call("GET", "/_pt/api/me", { cookie: jaySess.cookie })).status, 401);
  assert.equal((await login("jay", "a brand new passphrase")).r.status, 401);
  await call("POST", `/_pt/api/admin/users/${ids.jay}/enable`, { cookie: sam.cookie, csrf: sam.csrf, body: {} });
  assert.equal((await call("POST", `/_pt/api/admin/users/${ids.sam}/disable`, { cookie: sam.cookie, csrf: sam.csrf, body: {} })).status, 409, "cannot disable self / last admin");
});

test("new users must change their temporary password before anything else", async () => {
  const sam = await login("sam", PW);
  assert.equal((await call("POST", "/_pt/api/admin/users", { cookie: sam.cookie, csrf: sam.csrf, body: { username: "kai", password: "temporary passphrase 1" } })).status, 201);
  const kai = await login("kai", "temporary passphrase 1");
  assert.equal(kai.r.json.mustChangePassword, true);
  assert.equal((await call("GET", "/api/status", { cookie: kai.cookie })).status, 403);
  assert.equal((await call("POST", "/_pt/api/spaces", { cookie: kai.cookie, csrf: kai.csrf, body: { name: "x" } })).status, 403);
  assert.equal((await call("POST", "/_pt/api/password", { cookie: kai.cookie, csrf: kai.csrf, body: { current: "temporary passphrase 1", next: "kai chose this one!" } })).status, 200);
});

test("login rate limiting locks the username after repeated failures (even with the right password)", async () => {
  for (let i = 0; i < 6; i++) await login("sam", "definitely wrong one");
  const locked = await login("sam", PW);
  assert.equal(locked.r.status, 429); assert.ok(Number(locked.r.headers["retry-after"]) > 0);
});

test("MCP path and portal internals are not reachable via the proxy; health endpoint leaks nothing", async () => {
  const kai = await login("kai", "kai chose this one!");
  for (const p of ["/mcp/agents", "/MCP/agents", "/Mcp", "/%6dcp/agents"]) assert.equal((await call("GET", p, { cookie: kai.cookie })).status, 404, p);
  // request-target forms that could confuse routing/ACL checks are refused outright (never forwarded)
  for (const p of ["//mcp/agents", "//evil.example/x", "/x\\y", "/mcp/../mcp/agents", "/a/..%2f..%2fmcp/agents", "/a%2Fb", "/%2e%2e/mcp", "/a/./b", "/a%00b"]) assert.equal((await call("GET", p, { cookie: kai.cookie })).status, 400, p);
  const h = await call("GET", "/_pt/healthz");
  assert.deepEqual(h.json, { ok: true });
});

test("audit log records security events without secrets", () => {
  const events = store.recentAudit(500);
  assert.ok(events.some((e) => e.action === "login.failed") && events.some((e) => e.action === "space.member_removed"));
  const blob = JSON.stringify(events);
  assert.ok(!blob.includes(PW) && !blob.includes("scrypt$") && !blob.includes("sam-secret"));
});
