// Real-browser end-to-end: real Chromium + real gateway + real Paseo daemon + the stock Paseo web UI.
// Proves a signed-in browser lands in the working Paseo app with NO manual "add host" step (the bug that showed
// "Welcome to Paseo - Connect your computer"). Skipped unless PT_E2E_TOOLS points at a directory where
// `npm i playwright-core` + a Chromium (PLAYWRIGHT_BROWSERS_PATH) are installed. See tests/e2e/README.md.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { WebSocket } from "ws";
import { createGateway } from "../../gateway/src/server.ts";
import { Store } from "../../gateway/src/store.ts";
import { openDb } from "../../gateway/src/db.ts";
import { hashPassword } from "../../gateway/src/crypto.ts";

const TOOLS = process.env.PT_E2E_TOOLS;
test("stock Paseo web UI connects through the gateway after sign-in with no manual host setup", { skip: !TOOLS && "set PT_E2E_TOOLS to run", timeout: 120_000 }, async () => {
  const { chromium } = createRequire(join(TOOLS!, "x.js"))("playwright-core");
  const dir = mkdtempSync(join(tmpdir(), "pt-realui-")); const PW = "correct horse battery"; const REF = "u-sam00000002"; const PORT = 18231;
  const w = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "../../worker/src/worker.ts"), "--ref", REF, "--base", join(dir, "backends"), "--secrets-root", join(dir, "secrets"), "--port", String(PORT), "--paseo-bin", process.env.PT_PASEO_BIN ?? "/usr/bin/paseo"], { stdio: "ignore", detached: true });
  const gwRef: { close?: () => Promise<void> } = {}; let browser: { close: () => Promise<void> } | undefined;
  try {
    for (let i = 0; i < 180; i++) {
      try { const s = readFileSync(join(dir, "secrets", REF, "daemon-secret"), "utf8").trim();
        const ok = await new Promise<boolean>((r) => { const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { authorization: `Bearer ${s}` } }); ws.on("open", () => { ws.close(); r(true); }); ws.on("unexpected-response", () => r(false)); ws.on("error", () => r(false)); });
        if (ok) break; } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    writeFileSync(join(dir, "backends.json"), JSON.stringify({ backends: { [REF]: { port: PORT } } }));
    const store = new Store(openDb(":memory:"));
    // a hostname (not an IP): the app rewrites 127.0.0.1 to localhost, which is not how real deployments are reached
    const gw = createGateway({ dbPath: ":memory:", listenHost: "127.0.0.1", listenPort: 0, publicUrl: "http://localhost", allowedHosts: ["localhost"], cookieSecure: false, trustLoopbackProxy: false, backendsFile: join(dir, "backends.json"), secretsRoot: join(dir, "secrets"), queueDir: join(dir, "q"), controlSocket: join(dir, "c.sock") }, { store });
    gwRef.close = () => gw.close();
    const port = await gw.listen();
    store.createUser({ username: "sam", displayName: "Sam", passwordHash: await hashPassword(PW), role: "admin", mustChangePassword: false, backendRef: REF });
    const b = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--disable-software-rasterizer"] });
    browser = b;
    const p = await (await b.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    const base = `http://localhost:${port}`;
    await p.goto(base + "/"); await p.fill("#u", "sam"); await p.fill("#p", PW); await p.click("button[type=submit]");
    await p.waitForFunction(() => document.body.innerText.includes("New workspace"), undefined, { timeout: 60_000 });
    assert.ok(!p.url().includes("/welcome"), "not the first-run 'connect your computer' screen: " + p.url());
    const stored = await p.evaluate(() => localStorage.getItem("@paseo:daemon-registry") ?? "");
    assert.ok(stored.includes(`direct:localhost:${port}`), "the gateway address was registered as the host automatically");
    assert.ok(!stored.includes("password"), "no credential is stored in the browser");
    // the edge tab opens a native-feeling switcher inside the Paseo UI (no hop through the portal)
    await p.click('button[aria-label^="Paseo Together"]');
    await p.waitForSelector('[role=dialog] >> text=Where you\'re working', { timeout: 10_000 });
    assert.ok(await p.evaluate(() => !!document.querySelector('[role=dialog] [role=menuitemradio][aria-checked=true]')), "the current space is marked");
    assert.ok(await p.evaluate(() => !!document.querySelector('[role=dialog] a[href="/_pt/"]')), "the account/admin link is in the panel");
    // (the stock app swallows Escape at the window level, so closing is by the tab again or a click elsewhere)
    await p.click('button[aria-label^="Paseo Together"]');
    assert.equal(await p.evaluate(() => !!document.querySelector('[role=dialog][aria-label="Paseo Together"]')), false, "the tab closes the panel");
    await p.click('button[aria-label^="Paseo Together"]'); await p.waitForSelector('[role=dialog][aria-label="Paseo Together"]');
    await p.mouse.click(300, 400);
    assert.equal(await p.evaluate(() => !!document.querySelector('[role=dialog][aria-label="Paseo Together"]')), false, "a click elsewhere closes the panel");
    // sign-out must leave nothing of this user's Paseo state in the browser (shared computers)
    await p.goto(base + "/_pt/"); await p.waitForSelector("aside >> text=Sign out"); await p.click("aside >> text=Sign out"); await p.waitForSelector("#u");
    assert.equal(await p.evaluate(() => localStorage.getItem("@paseo:daemon-registry")), null, "the host list is cleared on sign-out");
    assert.ok(await p.evaluate(() => Object.keys(localStorage).every((k) => ["@paseo:app-settings", "@paseo:settings", "@paseo:settings-migrations", "@paseo:onboarding", "@paseo:changes-preferences", "@paseo:keyboard-shortcut-overrides", "@paseo:preferred-editor", "@paseo:sidebar-callout-dismissals", "@paseo:client-id-v1"].includes(k))), "only personal preferences remain");
  } finally {
    await browser?.close().catch(() => {}); await gwRef.close?.().catch(() => {});
    try { process.kill(-w.pid!, "SIGTERM"); } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 1500)); rmSync(dir, { recursive: true, force: true });
  }
});
