import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
const TOKEN = "sk-ant-oat01-" + "Zq".repeat(30);

function run(dir: string, ...args: string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, ...args], { input: args[3] === "-" ? readFileSync(join(dir, "tok")) : undefined, env: { PATH: process.env.PATH ?? "", PT_DB: join(dir, "gw.db"), PT_CREDENTIALS_DIR: join(dir, "cred") }, encoding: "utf8" });
}

test("add-login stores the token privately, shares it with everyone, and never prints it", () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-addlogin-"));
  try {
    writeFileSync(join(dir, "tok"), TOKEN + "\n", { mode: 0o600 });
    const r = run(dir, "add-login", "claude", "Team Claude", join(dir, "tok"));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
    assert.equal(readFileSync(join(dir, "cred", "1.secret"), "utf8"), TOKEN);
    assert.equal(statSync(join(dir, "cred", "1.secret")).mode & 0o777, 0o600);
    const db = new DatabaseSync(join(dir, "gw.db"));
    const row = db.prepare("SELECT name, kind, everyone, hint, created_by FROM credentials").get() as Record<string, unknown>;
    db.close();
    assert.deepEqual({ ...row }, { name: "Team Claude", kind: "claude_token", everyone: 1, hint: `${TOKEN.slice(0, 11)}…${TOKEN.slice(-4)}`, created_by: null });
    // the wrapper pipes the file in (the service user cannot read root's or a home directory's files)
    assert.equal(run(dir, "add-login", "claude", "Piped", "-").status, 0);
    // duplicate name and malformed token are refused
    assert.equal(run(dir, "add-login", "claude", "team claude", join(dir, "tok")).status, 1);
    writeFileSync(join(dir, "bad"), "not a token");
    const bad = run(dir, "add-login", "claude", "Other", join(dir, "bad"));
    assert.equal(bad.status, 1);
    assert.ok(!bad.stderr.includes("not a token"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

import { validateSecret, ENV_FOR_KIND } from "../src/credentials.ts";
test("OpenAI keys are accepted for Codex (delivered as CODEX_API_KEY) and Anthropic keys are not mistaken for them", () => {
  const key = "sk-proj-" + "D".repeat(40);
  assert.deepEqual(validateSecret("openai_api_key", key), { secret: key });
  assert.ok("error" in validateSecret("openai_api_key", "sk-ant-api03-" + "B".repeat(40)));
  assert.ok("error" in validateSecret("claude_token", key));
  assert.equal(ENV_FOR_KIND.openai_api_key, "CODEX_API_KEY");
});
