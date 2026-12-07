import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, statSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCredentialEnv } from "../src/credentials.ts";

const TOK = "sk-ant-oat01-" + "A".repeat(40);
const KEY = "sk-ant-api03-" + "B".repeat(40);
const mk = () => mkdtempSync(join(tmpdir(), "pt-cred-"));
const settings = (h: string) => JSON.parse(readFileSync(join(h, ".claude/settings.json"), "utf8"));

test("applies, preserves the user's own settings, is idempotent, and writes 0600", () => {
  const h = mk(); mkdirSync(join(h, ".claude"), { recursive: true });
  writeFileSync(join(h, ".claude/settings.json"), JSON.stringify({ model: "opus", env: { FOO: "bar" }, permissions: { allow: ["Bash(ls)"] } }));
  assert.deepEqual(applyCredentialEnv(h, { CLAUDE_CODE_OAUTH_TOKEN: TOK }).applied, ["CLAUDE_CODE_OAUTH_TOKEN"]);
  const s = settings(h);
  assert.equal(s.env.CLAUDE_CODE_OAUTH_TOKEN, TOK); assert.equal(s.env.FOO, "bar"); assert.equal(s.model, "opus"); assert.deepEqual(s.permissions, { allow: ["Bash(ls)"] });
  assert.equal(statSync(join(h, ".claude/settings.json")).mode & 0o777, 0o600);
  const before = readFileSync(join(h, ".claude/settings.json"), "utf8");
  applyCredentialEnv(h, { CLAUDE_CODE_OAUTH_TOKEN: TOK });
  assert.equal(readFileSync(join(h, ".claude/settings.json"), "utf8"), before, "idempotent");
  rmSync(h, { recursive: true, force: true });
});

test("revocation removes only what we set; the user's own env and a hand-set key survive", () => {
  const h = mk(); mkdirSync(join(h, ".claude"), { recursive: true });
  writeFileSync(join(h, ".claude/settings.json"), JSON.stringify({ env: { FOO: "bar", ANTHROPIC_API_KEY: "the-users-own-key-0000000000" } }));
  applyCredentialEnv(h, { CLAUDE_CODE_OAUTH_TOKEN: TOK });
  const r = applyCredentialEnv(h, {});
  assert.deepEqual(r.removed, ["CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.deepEqual(settings(h).env, { FOO: "bar", ANTHROPIC_API_KEY: "the-users-own-key-0000000000" }, "untouched keys stay, including one we never managed");
  applyCredentialEnv(h, { ANTHROPIC_API_KEY: KEY }); applyCredentialEnv(h, {});
  assert.equal(settings(h).env.FOO, "bar");
  rmSync(h, { recursive: true, force: true });
});

test("clean state: removing the last managed key drops the empty env block; no settings file is created needlessly", () => {
  const h = mk();
  applyCredentialEnv(h, { CLAUDE_CODE_OAUTH_TOKEN: TOK }); applyCredentialEnv(h, {});
  assert.equal("env" in settings(h), false);
  const h2 = mk(); applyCredentialEnv(h2, {}); assert.ok(existsSync(join(h2, ".claude/.paseo-together-managed.json")));
  rmSync(h, { recursive: true, force: true }); rmSync(h2, { recursive: true, force: true });
});

test("hostile input is rejected and never echoed; a corrupt user file is not overwritten", () => {
  const h = mk();
  for (const bad of [{ PATH: TOK }, { CLAUDE_CODE_OAUTH_TOKEN: "short" }, { CLAUDE_CODE_OAUTH_TOKEN: TOK + "\nX=1" }, { CLAUDE_CODE_OAUTH_TOKEN: 'a"b' + "c".repeat(30) }, { CLAUDE_CODE_OAUTH_TOKEN: 123 as unknown as string }, { ["__proto__"]: TOK }]) {
    assert.throws(() => applyCredentialEnv(h, bad), (e: Error) => !e.message.includes("sk-ant") && !e.message.includes(TOK));
  }
  assert.ok(!existsSync(join(h, ".claude/settings.json")), "nothing written on rejection");
  mkdirSync(join(h, ".claude"), { recursive: true }); writeFileSync(join(h, ".claude/settings.json"), "{ not json");
  assert.throws(() => applyCredentialEnv(h, { CLAUDE_CODE_OAUTH_TOKEN: TOK }), /not valid JSON/);
  assert.equal(readFileSync(join(h, ".claude/settings.json"), "utf8"), "{ not json", "the user's file is left exactly as it was");
  rmSync(h, { recursive: true, force: true });
});

const OAI = "sk-proj-" + "D".repeat(40);
test("an OpenAI key becomes Codex's API-key login (0600), is idempotent, and is removed when access is revoked", () => {
  const h = mk();
  assert.deepEqual(applyCredentialEnv(h, { CODEX_API_KEY: OAI }).applied, ["CODEX_API_KEY"]);
  const p = join(h, ".codex/auth.json");
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), { auth_mode: "apikey", OPENAI_API_KEY: OAI });
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.ok(!existsSync(join(h, ".claude/settings.json")) || !JSON.stringify(settings(h)).includes(OAI), "it is not leaked into Claude's settings");
  applyCredentialEnv(h, { CODEX_API_KEY: OAI });
  assert.deepEqual(applyCredentialEnv(h, {}).removed, ["CODEX_API_KEY"]);
  assert.ok(!existsSync(p));
  rmSync(h, { recursive: true, force: true });
});

test("a Codex login the person made themselves is never overwritten or removed", () => {
  const h = mk(); mkdirSync(join(h, ".codex"), { recursive: true });
  const mine = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "mine" } });
  writeFileSync(join(h, ".codex/auth.json"), mine);
  const r = applyCredentialEnv(h, { CODEX_API_KEY: OAI });
  assert.deepEqual(r.skipped, ["CODEX_API_KEY"]); assert.deepEqual(r.applied, []);
  assert.equal(readFileSync(join(h, ".codex/auth.json"), "utf8"), mine);
  applyCredentialEnv(h, {});
  assert.equal(readFileSync(join(h, ".codex/auth.json"), "utf8"), mine);
  rmSync(h, { recursive: true, force: true });
});
