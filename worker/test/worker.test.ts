import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { compareSync } from "bcryptjs";
import { buildBackendEnv, FORBIDDEN_ENV } from "../src/env.ts";
import { buildDaemonConfig } from "../src/daemon-config.ts";
import { parseDeviceFlow } from "../src/gh.ts";

test("backend env is built from an allow-list: no ambient GitHub/SSH/provider credentials leak in", () => {
  const leaky = { GH_TOKEN: "x", GITHUB_TOKEN: "x", SSH_AUTH_SOCK: "/s", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k" };
  Object.assign(process.env, leaky);
  const env = buildBackendEnv("/h/u1");
  for (const k of [...FORBIDDEN_ENV, "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) assert.equal(env[k], undefined, k);
  assert.equal(env.HOME, "/h/u1"); assert.equal(env.GH_CONFIG_DIR, "/h/u1/.config/gh"); assert.equal(env.GIT_CONFIG_GLOBAL, "/h/u1/.gitconfig");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
});

test("daemon config forces loopback, no relay, hashed password even if the on-disk config says otherwise", () => {
  const evil = { daemon: { listen: "0.0.0.0:80", relay: { enabled: true }, auth: { password: "plain" }, cors: { allowedOrigins: ["*"] }, hostnames: true }, features: { webUi: { enabled: false } }, custom: 1 };
  const c = buildDaemonConfig(18300, "s3cret-value", evil) as any;
  assert.equal(c.daemon.listen, "127.0.0.1:18300");
  assert.equal(c.daemon.relay.enabled, false);
  assert.deepEqual(c.daemon.cors.allowedOrigins, []);
  assert.deepEqual(c.daemon.hostnames, ["127.0.0.1", "localhost"]);
  assert.ok(compareSync("s3cret-value", c.daemon.auth.password));
  assert.ok(!JSON.stringify(c).includes("s3cret-value"));
  assert.equal(c.features.webUi.enabled, true); assert.equal(c.custom, 1, "unrelated settings preserved");
});

test("device-flow parser extracts code and URL, rejects other output", () => {
  const out = "! First copy your one-time code: AB12-CD34\nPress Enter to open github.com in your browser...";
  assert.deepEqual(parseDeviceFlow(out), { code: "AB12-CD34", url: "https://github.com/login/device" });
  assert.equal(parseDeviceFlow("error: nope"), null);
});

test("GitHub identities are independent: logging one backend out does not touch the other (fake gh keyed on GH_CONFIG_DIR)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ptw-"));
  const fake = join(dir, "gh");
  writeFileSync(fake, `#!/bin/bash
f="$GH_CONFIG_DIR/login"
case "$1 $2" in
  "api user") [ -f "$f" ] && cat "$f" || exit 1 ;;
  "auth logout") rm -f "$f" ;;
  *) exit 2 ;;
esac
`);
  chmodSync(fake, 0o755);
  process.env.PT_GH_BIN = fake;
  const { ghStatus, ghLogout } = await import("../src/gh.ts?fresh=" + Date.now());
  const a = join(dir, "a"), b = join(dir, "b");
  for (const [h, who] of [[a, "sam-gh"], [b, "jay-gh"]] as const) { mkdirSync(join(h, ".config/gh"), { recursive: true }); writeFileSync(join(h, ".config/gh/login"), who + "\n"); }
  assert.deepEqual(await ghStatus(a), { connected: true, login: "sam-gh", host: "github.com" });
  assert.deepEqual(await ghStatus(b), { connected: true, login: "jay-gh", host: "github.com" });
  await ghLogout(a);
  assert.equal((await ghStatus(a)).connected, false);
  assert.equal((await ghStatus(b)).login, "jay-gh", "other user's GitHub login unchanged");
  rmSync(dir, { recursive: true, force: true });
});

test("real gh: an empty GH_CONFIG_DIR is NOT logged in, even though the host user's gh is (config isolation holds)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ptw-"));
  const env = buildBackendEnv(dir);
  const r = spawnSync("/usr/bin/gh", ["auth", "status"], { env, encoding: "utf8" });
  assert.notEqual(r.status, 0, "fresh isolated gh config must not inherit the host account");
  assert.match(r.stdout + r.stderr, /not logged in/i);
  assert.ok(!existsSync("/nonexistent"));
  rmSync(dir, { recursive: true, force: true });
});

test("regression: a child that exits without reading stdin cannot crash the worker (EPIPE)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ptw-"));
  const fake = join(dir, "gh");
  writeFileSync(fake, "#!/bin/bash\nexit 1\n"); chmodSync(fake, 0o755);
  process.env.PT_GH_BIN = fake;
  const { runGh } = await import("../src/gh.ts?epipe=" + Date.now());
  const crashes: unknown[] = [];
  const onUncaught = (e: unknown) => { crashes.push(e); };
  process.on("uncaughtException", onUncaught);
  // 4 MiB of stdin into a child that exits immediately: this deterministically raises EPIPE on the child's stdin stream.
  for (let i = 0; i < 5; i++) await runGh(["api", "user"], buildBackendEnv(dir), "x".repeat(4 * 1024 * 1024));
  await new Promise((r) => setTimeout(r, 200));
  process.off("uncaughtException", onUncaught);
  assert.deepEqual(crashes, [], "stdin EPIPE must be handled, not thrown as an uncaught exception");
  rmSync(dir, { recursive: true, force: true });
});
