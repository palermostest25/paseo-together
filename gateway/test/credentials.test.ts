import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway, type Gateway } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { openDb } from "../src/db.ts";
import { hashPassword } from "../src/crypto.ts";

const PW = "correct horse battery";
const TOK1 = "sk-ant-oat01-" + "A1".repeat(30);
const TOK2 = "sk-ant-oat01-" + "B2".repeat(30);
const KEY1 = "sk-ant-api03-" + "C3".repeat(30);
let dir = "", gw: Gateway, port = 0, store: Store; const ids: Record<string, number> = {};
const SPACE_REF = { sam: "u-sam0000001", jay: "u-jay0000001", team: "s-team000001" };

function call(method: string, path: string, o: { cookie?: string; csrf?: string; body?: unknown } = {}) {
  return new Promise<{ status: number; json: any; text: string }>((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const r = http.request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, ...(data ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) } : {}), ...(o.cookie ? { cookie: o.cookie } : {}), ...(o.csrf ? { "x-pt-csrf": o.csrf } : {}) } }, (res) => {
      const c: Buffer[] = []; res.on("data", (d) => c.push(d)); res.on("end", () => { const text = Buffer.concat(c).toString(); let json: any = {}; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, json, text }); });
    }); r.on("error", reject); r.end(data);
  });
}
async function session(u: string) {
  return new Promise<{ cookie: string; csrf: string }>((resolve, reject) => {
    const body = JSON.stringify({ username: u, password: PW });
    const rq = http.request({ host: "127.0.0.1", port, method: "POST", path: "/_pt/api/login", headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } }, (res) => {
      const c: Buffer[] = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve({ cookie: String(res.headers["set-cookie"]?.[0]).split(";")[0]!, csrf: JSON.parse(Buffer.concat(c).toString()).csrf }));
    }); rq.on("error", reject); rq.end(body);
  });
}
// A stand-in for the real worker: connects to the real control hub the same way and records every credential update it is sent.
function fakeWorker(ref: string) {
  const secret = readFileSync(join(dir, "secrets", ref, "daemon-secret"), "utf8").trim();
  const received: Record<string, string>[] = [];
  const sock = net.createConnection(join(dir, "ctl.sock")); let buf = "";
  sock.on("error", () => {});
  sock.on("data", (d) => {
    buf += d.toString(); let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
      if (m.t === "challenge") sock.write(JSON.stringify({ ref, proof: createHmac("sha256", secret).update(m.nonce).digest("hex") }) + "\n");
      else if (m.id && m.op === "cred.apply") { received.push(m.env); sock.write(JSON.stringify({ id: m.id, result: { ok: true } }) + "\n"); }
    }
  });
  return { received, last: () => received.at(-1), close: () => sock.destroy() };
}
const until = async (cond: () => boolean, ms = 4000) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 25)); return cond(); };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pt-cred-gw-"));
  const reg: Record<string, { port: number }> = {};
  let p = 19001;
  for (const ref of Object.values(SPACE_REF)) { mkdirSync(join(dir, "secrets", ref), { recursive: true }); writeFileSync(join(dir, "secrets", ref, "daemon-secret"), `secret-for-${ref}\n`); reg[ref] = { port: p++ }; }
  writeFileSync(join(dir, "backends.json"), JSON.stringify({ backends: reg }));
  store = new Store(openDb(":memory:"));
  gw = createGateway({ dbPath: ":memory:", listenHost: "127.0.0.1", listenPort: 0, publicUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1"], cookieSecure: false, trustLoopbackProxy: false, backendsFile: join(dir, "backends.json"), secretsRoot: join(dir, "secrets"), queueDir: join(dir, "q"), controlSocket: join(dir, "ctl.sock"), credentialsDir: join(dir, "vault"), sweepIntervalMs: 60_000, credentialSyncMs: 60_000 }, { store });
  port = await gw.listen();
  const mkUser = async (u: string, role: "admin" | "member", ref: string) => { ids[u] = store.createUser({ username: u, displayName: u, passwordHash: await hashPassword(PW), role, mustChangePassword: false, backendRef: ref }).user.id; };
  await mkUser("sam", "admin", SPACE_REF.sam); await mkUser("jay", "member", SPACE_REF.jay);
  store.createSharedSpace("Team", ids.sam!, SPACE_REF.team);
});
after(async () => { await gw.close(); rmSync(dir, { recursive: true, force: true }); });

test("shared logins: admin-only, secret is write-only, delivered to exactly the people granted, revoked and rotated live", async () => {
  const sam = await session("sam"); const jay = await session("jay");
  const w = { sam: fakeWorker(SPACE_REF.sam), jay: fakeWorker(SPACE_REF.jay), team: fakeWorker(SPACE_REF.team) };
  // a worker connecting is brought up to date immediately (with nothing to give yet)
  assert.ok(await until(() => w.sam.received.length > 0 && w.jay.received.length > 0), "connect triggers a sync");
  assert.deepEqual(w.jay.last(), {});

  // only admins
  assert.equal((await call("GET", "/_pt/api/admin/credentials", { cookie: jay.cookie })).status, 403);
  assert.equal((await call("POST", "/_pt/api/admin/credentials", { cookie: jay.cookie, csrf: jay.csrf, body: { name: "x", kind: "claude_token", secret: TOK1 } })).status, 403);

  // validation
  const bad = (body: unknown) => call("POST", "/_pt/api/admin/credentials", { cookie: sam.cookie, csrf: sam.csrf, body });
  assert.equal((await bad({ name: "Team Claude", kind: "claude_token", secret: "short" })).status, 400);
  assert.equal((await bad({ name: "Team Claude", kind: "claude_token", secret: "not-a-claude-token-but-long-enough" })).status, 400);
  assert.equal((await bad({ name: "Team Claude", kind: "claude_token", secret: TOK1 + "\nEVIL=1" })).status, 400);
  assert.equal((await bad({ name: "Team Claude", kind: "wizard", secret: TOK1 })).status, 400);
  assert.equal((await bad({ name: "", kind: "claude_token", secret: TOK1 })).status, 400);
  assert.equal((await bad({ name: "Team Claude", kind: "claude_token", secret: TOK1, userIds: [9999] })).status, 400);

  // create: granted to Jay only
  const made = await bad({ name: "Team Claude", kind: "claude_token", secret: TOK1, everyone: false, userIds: [ids.jay] });
  assert.equal(made.status, 201);
  const credId = made.json.credential.id as number;
  assert.ok(!made.text.includes(TOK1) && !made.text.includes("A1A1A1"), "the secret is never echoed");
  assert.match(made.json.credential.hint, /^sk-ant-oat0….{4}$/);
  assert.ok(await until(() => w.jay.last()?.CLAUDE_CODE_OAUTH_TOKEN === TOK1), "Jay's environment received it");
  assert.deepEqual(w.sam.last(), {}, "Sam was not granted it, so his environment has nothing");
  assert.deepEqual(w.team.last(), {}, "a shared space uses its OWNER's (Sam's) entitlements, not another member's");
  const list = await call("GET", "/_pt/api/admin/credentials", { cookie: sam.cookie });
  assert.ok(!list.text.includes(TOK1), "never in the list either");
  assert.deepEqual(list.json.credentials[0].delivery, { ok: 1, pending: 0, failed: 0 });

  // storage: vault file is private, DB and audit have no secret
  const vaultFile = join(dir, "vault", `${credId}.secret`);
  assert.equal(statSync(vaultFile).mode & 0o777, 0o600); assert.equal(statSync(join(dir, "vault")).mode & 0o777, 0o700);
  assert.ok(!JSON.stringify(store.recentAudit(500)).includes("A1A1A1") && store.recentAudit(500).some((e) => e.action === "credential.created" && e.actor === "sam"));

  // what a person sees about themselves: names only
  const me = await call("GET", "/_pt/api/me", { cookie: jay.cookie });
  assert.deepEqual(me.json.sharedLogins, [{ name: "Team Claude", kind: "claude_token" }]); assert.ok(!me.text.includes(TOK1));
  assert.deepEqual((await call("GET", "/_pt/api/me", { cookie: sam.cookie })).json.sharedLogins, []);

  // everyone
  const put = (body: unknown) => call("PUT", `/_pt/api/admin/credentials/${credId}`, { cookie: sam.cookie, csrf: sam.csrf, body });
  assert.equal((await put({ everyone: true })).status, 200);
  assert.ok(await until(() => w.sam.last()?.CLAUDE_CODE_OAUTH_TOKEN === TOK1 && w.team.last()?.CLAUDE_CODE_OAUTH_TOKEN === TOK1), "everyone gets it, including shared spaces owned by Sam");

  // rotate: new secret delivered, old gone
  assert.equal((await put({ secret: TOK2 })).status, 200);
  assert.ok(await until(() => w.jay.last()?.CLAUDE_CODE_OAUTH_TOKEN === TOK2));
  assert.equal(readFileSync(vaultFile, "utf8"), TOK2);
  assert.equal((await put({ secret: "nope" })).status, 400, "a bad rotation changes nothing");
  assert.equal(readFileSync(vaultFile, "utf8"), TOK2);

  // revoke: back to specific people, Sam loses it live
  assert.equal((await put({ everyone: false, userIds: [ids.jay] })).status, 200);
  assert.ok(await until(() => Object.keys(w.sam.last() ?? { x: 1 }).length === 0 && Object.keys(w.team.last() ?? { x: 1 }).length === 0), "revoked live");
  assert.equal(w.jay.last()?.CLAUDE_CODE_OAUTH_TOKEN, TOK2, "Jay keeps it");

  // two of the same kind: the oldest wins, a different kind is delivered alongside
  const second = await bad({ name: "Backup Claude", kind: "claude_token", secret: TOK1, userIds: [ids.jay] });
  const api = await bad({ name: "API key", kind: "anthropic_api_key", secret: KEY1, userIds: [ids.jay] });
  assert.equal((await bad({ name: "team claude", kind: "claude_token", secret: TOK1 })).status, 409, "names are unique, case-insensitively");
  assert.ok(await until(() => w.jay.last()?.ANTHROPIC_API_KEY === KEY1));
  assert.equal(w.jay.last()?.CLAUDE_CODE_OAUTH_TOKEN, TOK2, "oldest credential of a kind wins");
  for (const id of [second.json.credential.id, api.json.credential.id]) await call("DELETE", `/_pt/api/admin/credentials/${id}`, { cookie: sam.cookie, csrf: sam.csrf });

  // delete: removed everywhere, file gone
  assert.equal((await call("DELETE", `/_pt/api/admin/credentials/${credId}`, { cookie: sam.cookie, csrf: sam.csrf })).status, 200);
  assert.ok(await until(() => Object.keys(w.jay.last() ?? { x: 1 }).length === 0));
  assert.ok(!existsSync(vaultFile) && readdirSync(join(dir, "vault")).length === 0);
  assert.equal((await call("GET", "/_pt/api/admin/credentials", { cookie: sam.cookie })).json.credentials.length, 0);

  // a worker that connects AFTER a grant is brought up to date on connect
  const late = await bad({ name: "Late", kind: "claude_token", secret: TOK1, everyone: true });
  w.jay.close(); await new Promise((r) => setTimeout(r, 200));
  const jay2 = fakeWorker(SPACE_REF.jay);
  assert.ok(await until(() => jay2.last()?.CLAUDE_CODE_OAUTH_TOKEN === TOK1), "reconnecting worker is caught up");
  void late; jay2.close(); w.sam.close(); w.team.close();
});
