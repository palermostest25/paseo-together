import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { openDb } from "../src/db.ts";

async function failedLoginIp(over: { trustLoopbackProxy: boolean; trustedProxies?: string[] }): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "pt-trust-"));
  const store = new Store(openDb(":memory:"));
  const gw = createGateway({ dbPath: ":memory:", listenHost: "127.0.0.1", listenPort: 0, publicUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1"], cookieSecure: false, ...over, backendsFile: join(dir, "b.json"), secretsRoot: join(dir, "s"), queueDir: join(dir, "q"), controlSocket: join(dir, "c.sock"), sweepIntervalMs: 60_000 }, { store });
  const port = await gw.listen();
  try {
    const body = JSON.stringify({ username: "nobody", password: "whatever it is" });
    await new Promise<void>((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, method: "POST", path: "/_pt/api/login", headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "cf-connecting-ip": "203.0.113.9" } }, (res) => { res.resume(); res.on("end", resolve); });
      r.on("error", reject); r.end(body);
    });
    return String((store.recentAudit(5).find((e) => e.action === "login.failed") as { ip: string } | undefined)?.ip);
  } finally { await gw.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("forwarded client IPs are ignored unless the TCP peer is a trusted proxy", async () => {
  assert.equal(await failedLoginIp({ trustLoopbackProxy: false }), "127.0.0.1", "untrusted peer: header ignored (cannot be spoofed)");
  assert.equal(await failedLoginIp({ trustLoopbackProxy: false, trustedProxies: ["192.168.1.10"] }), "127.0.0.1", "peer not on the list: header ignored");
  assert.equal(await failedLoginIp({ trustLoopbackProxy: true }), "203.0.113.9", "loopback proxy trusted");
  assert.equal(await failedLoginIp({ trustLoopbackProxy: false, trustedProxies: ["127.0.0.1"] }), "203.0.113.9", "explicitly listed proxy trusted");
});
