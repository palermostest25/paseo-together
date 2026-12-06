import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Regression: the service is started through the /opt/paseo-together/current SYMLINK. A path-equality "am I main?" check
// made the gateway exit 0 without doing anything. Start it exactly that way and require it to listen.
test("gateway starts when launched through a symlinked path (as systemd does)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-entry-"));
  const link = join(dir, "current-server.ts");
  symlinkSync(join(import.meta.dirname, "../src/server.ts"), link);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", link], {
    env: { PATH: process.env.PATH ?? "", PT_LISTEN: "127.0.0.1:18096", PT_PUBLIC_URL: "https://x.example", PT_ALLOWED_HOSTS: "x.example", PT_DB: join(dir, "g.db"), PT_BACKENDS_FILE: join(dir, "b.json"), PT_SECRETS_ROOT: join(dir, "s"), PT_QUEUE_DIR: join(dir, "q"), PT_CONTROL_SOCKET: join(dir, "c.sock") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
  const outcome = await Promise.race([
    (async () => { for (let i = 0; i < 100 && !out.includes("listening on"); i++) await new Promise((r) => setTimeout(r, 100)); return out.includes("listening on") ? "listening" : "silent"; })(),
    exited.then(() => "exited"),
  ]);
  try {
    assert.equal(outcome, "listening", `gateway must stay up and listen, got: ${outcome}`);
    const r = await fetch("http://127.0.0.1:18096/_pt/readyz");
    assert.deepEqual(await r.json(), { ok: true });
  } finally { child.kill("SIGTERM"); await exited; rmSync(dir, { recursive: true, force: true }); }
});
