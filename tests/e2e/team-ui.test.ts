// Real browser + stock Paseo web UI in team mode: per-account sidebar and the in-app share panel. Skipped unless PT_E2E_TOOLS is set.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { WebSocket } from "ws";
import { createGateway } from "../../gateway/src/server.ts";
import { Store } from "../../gateway/src/store.ts";
import { openDb } from "../../gateway/src/db.ts";
import { hashPassword } from "../../gateway/src/crypto.ts";

const TOOLS = process.env.PT_E2E_TOOLS;
const SHOTS = process.env.PT_E2E_SHOTS;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
test("team mode in the stock UI: owner shares a project from inside Paseo and it appears for the other person", { skip: !TOOLS && "set PT_E2E_TOOLS to run", timeout: 180_000 }, async () => {
  const { chromium } = createRequire(join(TOOLS!, "x.js"))("playwright-core");
  const paseoRequire = createRequire("/usr/lib/node_modules/@getpaseo/cli/package.json");
  const { DaemonClient } = await import(paseoRequire.resolve("@getpaseo/client/internal/daemon-client"));
  const dir = mkdtempSync(join(tmpdir(), "pt-teamui-")), PW = "correct horse battery", REF = "u-teamui0001", PORT = 18261;
  mkdirSync(join(dir, "skylark-website"));
  const w = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "../../worker/src/worker.ts"), "--ref", REF, "--base", join(dir, "backends"), "--secrets-root", join(dir, "secrets"), "--port", String(PORT)], { stdio: "ignore", detached: true });
  const cred = join(dir, "backends", REF, "home", ".paseo", "local-credential");
  let browser: any, close: undefined | (() => Promise<void>);
  try {
    for (let i = 0; i < 180; i++) { try { readFileSync(cred); if (await new Promise((r) => { const s = new WebSocket(`ws://127.0.0.1:${PORT}/ws`); s.on("open", () => { s.close(); r(true); }); s.on("error", () => r(false)); })) break; } catch { /* wait */ } await sleep(500); }
    const store = new Store(openDb(":memory:"));
    const gw = createGateway({ dbPath: ":memory:", listenHost: "127.0.0.1", listenPort: 0, publicUrl: "http://localhost", allowedHosts: ["localhost"], cookieSecure: false, trustLoopbackProxy: false, backendsFile: join(dir, "none.json"), secretsRoot: join(dir, "secrets"), controlSocket: join(dir, "c.sock"), queueDir: join(dir, "q"), teamUrl: `http://127.0.0.1:${PORT}`, teamCredentialFile: cred }, { store });
    close = () => gw.close();
    const port = await gw.listen();
    for (const [u, role] of [["denby", "admin"], ["jay", "member"]] as const) store.createUser({ username: u, displayName: u === "jay" ? "Jay" : "Denby", passwordHash: await hashPassword(PW), role, mustChangePassword: false, backendRef: `u-${u}000000` });
    // the project already exists in the shared Paseo, as it does on a real install
    const seed = new DaemonClient({ url: `ws://127.0.0.1:${PORT}/ws`, clientId: "seed", clientType: "cli", reconnect: { enabled: false }, password: readFileSync(join(dir, "secrets", REF, "daemon-secret"), "utf8").trim(), webSocketFactory: (u: string, o: any) => new WebSocket(u, o?.protocols, { headers: o?.headers }) });
    await seed.connect(); await seed.openProject(join(dir, "skylark-website")); await seed.close();

    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--disable-software-rasterizer"] });
    const base = `http://localhost:${port}`;
    const signIn = async (user: string) => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
      const p = await ctx.newPage();
      await p.goto(base + "/"); await p.fill("#u", user); await p.fill("#p", PW); await p.click("button[type=submit]");
      await p.waitForFunction(() => document.body.innerText.includes("New workspace"), undefined, { timeout: 60_000 });
      const skip = p.getByText("Skip setup"); if (await skip.waitFor({ timeout: 4000 }).then(() => true, () => false)) await skip.click();
      return p;
    };
    const sidebarHas = (p: any) => p.evaluate(() => document.body.innerText.includes("skylark-website"));
    const owner = await signIn("denby"), jay = await signIn("jay");
    await owner.waitForFunction(() => document.body.innerText.includes("skylark-website"), undefined, { timeout: 30_000 });
    await sleep(1500);
    assert.equal(await sidebarHas(jay), false, "Jay's sidebar does not show the owner's project");

    await owner.click('button[aria-label^="Paseo Together"]');
    await owner.getByRole("dialog", { name: "Paseo Together" }).getByText("skylark-website").first().click();
    await owner.getByRole("dialog", { name: "Paseo Together" }).getByText("Jay", { exact: true }).click();
    await owner.getByRole("dialog", { name: "Paseo Together" }).getByText("Saved.").waitFor();
    if (SHOTS) await owner.screenshot({ path: join(SHOTS, "team-owner.png") });
    await jay.waitForFunction(() => document.body.innerText.includes("skylark-website"), undefined, { timeout: 30_000 });
    if (SHOTS) await jay.screenshot({ path: join(SHOTS, "team-jay.png") });

    // and taking it back removes it from Jay's sidebar without a reload
    await owner.getByRole("dialog", { name: "Paseo Together" }).getByText("Jay", { exact: true }).click();
    await jay.waitForFunction(() => !document.body.innerText.includes("skylark-website"), undefined, { timeout: 30_000 });
  } finally {
    await browser?.close().catch(() => {}); await close?.().catch(() => {});
    try { process.kill(-w.pid!, "SIGTERM"); } catch { /* gone */ }
    await sleep(1500); rmSync(dir, { recursive: true, force: true });
  }
});
