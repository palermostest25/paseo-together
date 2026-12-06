import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Regression: provisioner launched through a symlink must actually run (it silently did nothing before).
test("provisioner runs when launched through a symlinked path and processes a valid request (dry-run)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-prov-"));
  mkdirSync(join(dir, "provision-queue"), { recursive: true });
  writeFileSync(join(dir, "provision-queue", "u-0123456789.json"), JSON.stringify({ ref: "u-0123456789", kind: "personal", owner: "x" }));
  writeFileSync(join(dir, "provision-queue", "u-ffffffffff.json"), "{ not json");
  const link = join(dir, "current-provision.ts");
  symlinkSync(join(import.meta.dirname, "../src/provision.ts"), link);
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", link], { env: { PATH: process.env.PATH ?? "", PT_ROOT: dir, PT_DRY_RUN: "1" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[provision\] u-0123456789 \(personal\) -> user pt-u-0123456789, port 18200/);
  assert.match(r.stdout, /would run: useradd/);
  assert.match(r.stderr, /rejecting malformed request/);
  rmSync(dir, { recursive: true, force: true });
});
