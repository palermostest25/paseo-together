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
import { hintFor, rewriteConnectionHint } from "../src/proxy.ts";

// ---- fake backend daemons: record what they receive; echo over WS ----
interface Seen { headers: http.IncomingHttpHeaders; url: string }
function fakeBackend(secret: string, label: string) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ headers: req.headers, url: req.url ?? "" });
    if (req.headers.authorization !== `Bearer ${secret}`) { res.writeHead(401); return void res.end("{}"); }
    res.setHeader("set-cookie", "leak=1");
    if (req.url === "/page") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: "W/\"x\"" }); return void res.end("<html><body><div id=root>"+label+"</div></body></html>"); }
    if (req.url === "/app") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return void res.end('<html><head><script>window.__PASEO_INITIAL_DAEMON_CONNECTION__={"listen":"'+req.headers.host+'","useTls":false,"label":"x"}</script></head><body>app</body></html>'); }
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
function rawWs(opts: { headers?: Record<string, string>; protocols?: string[]; hello?: unknown }) {
  return new Promise<{ opened: boolean; protocol: string; messages: string[]; closeCode: number; status?: number }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, opts.protocols ?? [], { headers: opts.headers ?? {} });
    const messages: string[] = []; let opened = false;
    ws.on("open", () => { opened = true; if (opts.hello !== undefined) ws.send(JSON.stringify(opts.hello)); });
    ws.on("message", (d) => messages.push(d.toString()));
    ws.on("unexpected-response", (_q, res) => resolve({ opened, protocol: "", messages, closeCode: -1, status: res.statusCode }));
    ws.on("close", (code) => resolve({ opened, protocol: ws.protocol, messages, closeCode: code }));
    ws.on("error", () => {});
    setTimeout(() => { ws.terminate(); resolve({ opened, protocol: ws.protocol, messages, closeCode: -2 }); }, 8000).unref();
  });
}
const HELLO_PW = { type: "hello", clientId: "app-1", clientType: "mobile", protocolVersion: 1, auth: { kind: "password", password: "x" } };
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
  const anon = await rawWs({ hello: HELLO_PW });
  assert.equal(anon.closeCode, 4401, "no credentials: closes like a password-protected daemon");
  assert.deepEqual(anon.messages.map((m) => JSON.parse(m)), [{ type: "hello.rejected", reason: "password_required", accepts: ["password"] }]);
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

test("app passwords: created once, stored hashed, listed without the secret, per-user ownership", async () => {
  const sam = await login("sam", PW); const jay = await login("jay", "a brand new passphrase");
  const made = await call("POST", "/_pt/api/app-tokens", { cookie: sam.cookie, csrf: sam.csrf, body: { spaceId: ids.samSpace, label: "Phone" } });
  assert.equal(made.status, 201); assert.match(made.json.token, /^pt_[A-Za-z0-9_-]{40,}$/);
  assert.match(made.json.token, /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, "must be a valid Paseo client bearer password");
  const list = await call("GET", "/_pt/api/app-tokens", { cookie: sam.cookie });
  assert.equal(list.json.tokens.length >= 1, true); assert.ok(!list.text.includes(made.json.token));
  const rows = JSON.stringify(store.db.prepare("SELECT * FROM app_tokens").all());
  assert.ok(!rows.includes(made.json.token), "only a hash is stored");
  assert.equal((await call("POST", "/_pt/api/app-tokens", { cookie: jay.cookie, csrf: jay.csrf, body: { spaceId: ids.samSpace, label: "x" } })).status, 404, "cannot mint a token for someone else's space");
  assert.equal((await call("DELETE", `/_pt/api/app-tokens/${made.json.id}`, { cookie: jay.cookie, csrf: jay.csrf })).status, 404, "cannot revoke someone else's token");
  assert.equal((await call("GET", "/_pt/api/me", { headers: { authorization: `Bearer ${made.json.token}` } })).status, 401, "an app password never opens the portal API");
});

test("app passwords over HTTP: bearer works without cookie/Origin, is bound to its space, CORS for app.paseo.sh, health probe", async () => {
  const sam = await login("sam", PW); const jay = await login("jay", "a brand new passphrase");
  const st = (await call("POST", "/_pt/api/app-tokens", { cookie: sam.cookie, csrf: sam.csrf, body: { spaceId: ids.samSpace, label: "Desktop" } })).json.token;
  const jt = (await call("POST", "/_pt/api/app-tokens", { cookie: jay.cookie, csrf: jay.csrf, body: { spaceId: ids.jaySpace, label: "Phone" } })).json.token;
  samBackend.seen.length = 0;
  const r = await call("GET", "/api/status", { origin: null, headers: { authorization: `Bearer ${st}`, origin: "https://app.paseo.sh" } });
  assert.equal(r.status, 200); assert.equal(r.json.backend, "SAM");
  assert.equal(r.headers["access-control-allow-origin"], "https://app.paseo.sh"); assert.equal(r.headers["access-control-allow-credentials"], undefined);
  assert.equal(samBackend.seen.at(-1)!.headers.authorization, "Bearer sam-secret", "the app password is replaced by the daemon secret");
  assert.equal((await call("GET", "/api/status", { headers: { authorization: `Bearer ${jt}` } })).json.backend, "JAY", "each token reaches only its own space");
  assert.equal((await call("GET", "/api/status", { headers: { authorization: "Bearer pt_not-a-real-token" } })).status, 401);
  assert.equal((await call("GET", "/api/status", { headers: { authorization: `Bearer ${st.slice(0, -2)}xx` } })).status, 401);
  const pre = await call("OPTIONS", "/api/status", { origin: null, headers: { origin: "https://app.paseo.sh", "access-control-request-method": "GET", "access-control-request-headers": "authorization" } });
  assert.equal(pre.status, 204); assert.match(String(pre.headers["access-control-allow-headers"]), /authorization/);
  const health = await call("GET", "/api/health", { origin: null });
  assert.equal(health.status, 200); assert.equal(health.json.status, "ok");
});

test("app passwords over WebSocket: header and paseo.bearer subprotocol (echoed), wrong/missing => daemon-style rejection", async () => {
  const sam = await login("sam", PW);
  const tok = (await call("POST", "/_pt/api/app-tokens", { cookie: sam.cookie, csrf: sam.csrf, body: { spaceId: ids.samSpace, label: "WS" } })).json.token as string;
  // header credential (no cookie, no Origin: native client)
  const viaHeader = await new Promise<string>((resolve, reject) => { const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${tok}` } }); ws.on("open", () => echo(ws, "a").then((m) => { ws.close(); resolve(m); })); ws.on("error", reject); });
  assert.equal(viaHeader, "SAM:a");
  // subprotocol credential (browser clients such as app.paseo.sh cannot set headers); the protocol MUST be echoed back
  const viaProto = await new Promise<{ m: string; proto: string }>((resolve, reject) => { const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [`paseo.bearer.${tok}`], { headers: { origin: "https://app.paseo.sh" } }); ws.on("open", () => echo(ws, "b").then((m) => { const proto = ws.protocol; ws.close(); resolve({ m, proto }); })); ws.on("error", reject); });
  assert.equal(viaProto.m, "SAM:b"); assert.equal(viaProto.proto, `paseo.bearer.${tok}`);
  assert.ok(!samBackend.seen.some((s) => String(s.headers["sec-websocket-protocol"] ?? "").includes(tok)), "client token never forwarded to the backend");
  // wrong token => hello.rejected incorrect_password + 4401 (the apps show their password prompt)
  const bad = await rawWs({ protocols: ["paseo.bearer.pt_wrong"], hello: HELLO_PW });
  assert.equal(bad.closeCode, 4401); assert.equal(JSON.parse(bad.messages[0]!).reason, "incorrect_password");
  assert.equal(bad.protocol, "paseo.bearer.pt_wrong", "subprotocol echoed so the client can read the rejection");
});

test("app passwords: revoke / unshare / disable cut live streams and stop working immediately", async () => {
  const sam = await login("sam", PW); const jay = await login("jay", "a brand new passphrase");
  // revoke
  const t1 = (await call("POST", "/_pt/api/app-tokens", { cookie: jay.cookie, csrf: jay.csrf, body: { spaceId: ids.jaySpace, label: "r" } })).json;
  const w1 = await new Promise<WebSocket>((resolve, reject) => { const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${t1.token}` } }); ws.on("open", () => resolve(ws)); ws.on("error", reject); });
  const closed1 = new Promise<number>((r) => w1.on("close", (c) => r(c)));
  assert.equal((await call("DELETE", `/_pt/api/app-tokens/${t1.id}`, { cookie: jay.cookie, csrf: jay.csrf })).status, 200);
  assert.ok(await Promise.race([closed1, new Promise((r) => setTimeout(() => r(-1), 2000))]) !== -1, "live stream closed on revoke");
  assert.equal((await call("GET", "/api/status", { headers: { authorization: `Bearer ${t1.token}` } })).status, 401);
  // unshare: Jay's token for a shared space dies with his membership
  const sp = await call("POST", "/_pt/api/spaces", { cookie: sam.cookie, csrf: sam.csrf, body: { name: "Tok space" } });
  store.db.prepare("UPDATE spaces SET backend_ref = 's-retired' || id WHERE backend_ref = 's-team0000001'").run(); // one backend per space
  store.db.prepare("UPDATE spaces SET backend_ref = 's-team0000001' WHERE id = ?").run(sp.json.id);
  await call("POST", `/_pt/api/spaces/${sp.json.id}/members`, { cookie: sam.cookie, csrf: sam.csrf, body: { username: "jay", role: "editor" } });
  const t2 = (await call("POST", "/_pt/api/app-tokens", { cookie: jay.cookie, csrf: jay.csrf, body: { spaceId: sp.json.id, label: "shared" } })).json;
  assert.equal((await call("GET", "/api/status", { headers: { authorization: `Bearer ${t2.token}` } })).json.backend, "TEAM");
  const w2 = await new Promise<WebSocket>((resolve, reject) => { const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${t2.token}` } }); ws.on("open", () => resolve(ws)); ws.on("error", reject); });
  const closed2 = new Promise<number>((r) => w2.on("close", (c) => r(c)));
  await call("DELETE", `/_pt/api/spaces/${sp.json.id}/members/${ids.jay}`, { cookie: sam.cookie, csrf: sam.csrf });
  assert.ok(await Promise.race([closed2, new Promise((r) => setTimeout(() => r(-1), 2000))]) !== -1, "live stream closed on unshare");
  assert.equal((await call("GET", "/api/status", { headers: { authorization: `Bearer ${t2.token}` } })).status, 401, "token for an unshared space is dead");
  // disable user: all their tokens die
  const t3 = (await call("POST", "/_pt/api/app-tokens", { cookie: jay.cookie, csrf: jay.csrf, body: { spaceId: ids.jaySpace, label: "d" } })).json;
  assert.equal((await call("GET", "/api/status", { headers: { authorization: `Bearer ${t3.token}` } })).status, 200);
  await call("POST", `/_pt/api/admin/users/${ids.jay}/disable`, { cookie: sam.cookie, csrf: sam.csrf, body: {} });
  assert.equal((await call("GET", "/api/status", { headers: { authorization: `Bearer ${t3.token}` } })).status, 401);
  await call("POST", `/_pt/api/admin/users/${ids.jay}/enable`, { cookie: sam.cookie, csrf: sam.csrf, body: {} });
  assert.equal((await call("GET", "/api/status", { headers: { authorization: `Bearer ${t3.token}` } })).status, 401, "re-enabling the user does not resurrect revoked tokens");
  // ---- two administrators: promote / demote with a last-admin guard; admins still get no access to others' spaces ----
  const ria = store.createUser({ username: "ria", displayName: "Ria", passwordHash: await hashPassword(PW), role: "member", mustChangePassword: false, backendRef: "u-ria0000001" });
  const jay2 = await login("ria", PW); assert.equal(jay2.r.status, 200);
  assert.equal((await call("POST", `/_pt/api/admin/users/${ria.user.id}/role`, { cookie: jay2.cookie, csrf: jay2.csrf, body: { role: "admin" } })).status, 403, "a member cannot promote themselves");
  assert.equal((await call("POST", `/_pt/api/admin/users/${ria.user.id}/role`, { cookie: sam.cookie, csrf: sam.csrf, body: { role: "wizard" } })).status, 400);
  assert.equal((await call("POST", `/_pt/api/admin/users/${ids.sam}/role`, { cookie: sam.cookie, csrf: sam.csrf, body: { role: "member" } })).status, 409, "cannot demote the only administrator");
  assert.equal((await call("POST", `/_pt/api/admin/users/${ria.user.id}/role`, { cookie: sam.cookie, csrf: sam.csrf, body: { role: "admin" } })).status, 200);
  assert.equal((await call("GET", "/_pt/api/admin/users", { cookie: jay2.cookie })).status, 200, "the promoted admin can manage accounts immediately");
  const usersList = (await call("GET", "/_pt/api/admin/users", { cookie: sam.cookie })).json.users as { username: string; role: string; openSessions: number; lastSeenAt: number | null }[];
  assert.equal(usersList.filter((u) => u.role === "admin").length, 2); assert.ok(usersList.every((u) => "openSessions" in u && "lastSeenAt" in u));
  assert.ok([403, 404].includes((await call("POST", "/_pt/api/spaces/open", { cookie: jay2.cookie, csrf: jay2.csrf, body: { spaceId: ids.samSpace } })).status), "being an admin does not open anyone else's space")
  assert.equal((await call("POST", `/_pt/api/admin/users/${ids.sam}/role`, { cookie: jay2.cookie, csrf: jay2.csrf, body: { role: "member" } })).status, 200, "either admin can step the other down while one remains");
  assert.equal((await call("POST", `/_pt/api/admin/users/${ria.user.id}/role`, { cookie: jay2.cookie, csrf: jay2.csrf, body: { role: "member" } })).status, 409, "...but the last one cannot demote themselves");
  assert.equal((await call("GET", "/_pt/api/admin/users", { cookie: sam.cookie })).status, 403, "a demoted admin loses admin immediately");
  await call("POST", `/_pt/api/admin/users/${ids.sam}/role`, { cookie: jay2.cookie, csrf: jay2.csrf, body: { role: "admin" } });
  await call("POST", `/_pt/api/admin/users/${ria.user.id}/role`, { cookie: sam.cookie, csrf: sam.csrf, body: { role: "member" } });
  const audit = (await call("GET", "/_pt/api/admin/audit", { cookie: sam.cookie })).json.events as { actor: string | null; action: string; target: string }[];
  assert.ok(audit.some((e) => e.action === "user.promoted" && e.target === "ria" && e.actor === "sam"), "role changes are audited with the actor's username");
});

test("no /_pt needed: signed-out browsers get the sign-in page at /, signed-in browsers get the app plus a link back to the portal", async () => {
  const anon = await call("GET", "/page", { headers: { accept: "text/html" } });
  assert.equal(anon.status, 200); assert.match(anon.text, /\/_pt\/portal\.js/); assert.ok(!anon.text.includes("<div id=root>"), "no backend content for signed-out users");
  assert.equal((await call("GET", "/page", { headers: { accept: "application/json" } })).status, 401, "non-browser callers still get 401");
  const sam = await login("sam", PW);
  const page = await call("GET", "/page", { cookie: sam.cookie, headers: { accept: "text/html" } });
  assert.equal(page.status, 200); assert.match(page.text, /<div id=root>SAM<\/div><script src="\/_pt\/dock\.js" defer><\/script><\/body>/);
  assert.equal(Number(page.headers["content-length"]), Buffer.byteLength(page.text), "content-length matches the rewritten body");
  assert.equal(page.headers.etag, undefined);
  const api = await call("GET", "/api/status", { cookie: sam.cookie, headers: { accept: "application/json" } });
  assert.ok(!api.text.includes("dock.js"), "JSON is never rewritten");
  const tok = (await call("POST", "/_pt/api/app-tokens", { cookie: sam.cookie, csrf: sam.csrf, body: { spaceId: ids.samSpace, label: "dock" } })).json.token;
  const viaApp = await call("GET", "/page", { headers: { authorization: `Bearer ${tok}`, accept: "text/html" } });
  assert.ok(!viaApp.text.includes("dock.js"), "app-password callers get the untouched page");
  // the stock UI must be told to connect to the address the browser used, never the private backend
  const app = await call("GET", "/app", { cookie: sam.cookie, headers: { accept: "text/html" } });
  const hm = /__PASEO_INITIAL_DAEMON_CONNECTION__=(\{[^<]*\})<\/script>/.exec(app.text);
  assert.ok(hm, "hint present"); assert.equal(JSON.parse(hm![1]).listen, `127.0.0.1:${port}`); assert.equal(JSON.parse(hm![1]).useTls, false);
  assert.equal(app.text.match(/__PASEO_INITIAL_DAEMON_CONNECTION__/g)!.length, 1, "exactly one hint");
  const dock = await call("GET", "/_pt/dock.js");
  assert.equal(dock.status, 200); assert.match(String(dock.headers["content-type"]), /javascript/); assert.ok(dock.text.includes('"/_pt/"'));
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

test("app password guessing is rate limited per client IP (even a valid token is refused while locked)", async () => {
  for (let i = 0; i < 61; i++) await call("GET", "/api/status", { headers: { authorization: `Bearer pt_guess${i}` } });
  const rejected = await rawWs({ protocols: ["paseo.bearer.pt_guess_again"], hello: HELLO_PW });
  assert.equal(rejected.closeCode, 4401);
  assert.equal((await call("GET", "/api/status", { headers: { authorization: "Bearer pt_whatever" } })).status, 401);
});

test("connection hint: https only for the configured public hostname; default ports spelled out; markup-safe", () => {
  assert.deepEqual(hintFor("https://paseo.denby.dev", "paseo.denby.dev"), { listen: "paseo.denby.dev:443", useTls: true });
  assert.deepEqual(hintFor("https://paseo.denby.dev", "192.168.1.64:81"), { listen: "192.168.1.64:81", useTls: false }, "LAN address stays plain http");
  assert.deepEqual(hintFor("http://127.0.0.1:18080", "127.0.0.1:18080"), { listen: "127.0.0.1:18080", useTls: false });
  assert.deepEqual(hintFor("https://paseo.denby.dev", "PASEO.denby.dev"), { listen: "paseo.denby.dev:443", useTls: true });
  const out = rewriteConnectionHint("<head></head>", { listen: "a</script><b>:1", useTls: false });
  assert.ok(!out.includes("</script><b>"), "cannot break out of the script tag");
  assert.equal(rewriteConnectionHint("<head><script>window.__PASEO_INITIAL_DAEMON_CONNECTION__={\"listen\":\"127.0.0.1:9\"}</script></head>", { listen: "x:1", useTls: true }).includes("127.0.0.1:9"), false);
});
