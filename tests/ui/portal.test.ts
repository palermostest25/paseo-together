// jsdom smoke test of the REAL portal.js against the REAL gateway (not a real browser: see docs/test-report.md).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { createGateway, type Gateway } from "../../gateway/src/server.ts";
import { Store } from "../../gateway/src/store.ts";
import { openDb } from "../../gateway/src/db.ts";
import { hashPassword } from "../../gateway/src/crypto.ts";

let gw: Gateway, port = 0, dir = "";
const PW = "correct horse battery";
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pt-ui-"));
  const store = new Store(openDb(":memory:"));
  gw = createGateway({ dbPath: ":memory:", listenHost: "127.0.0.1", listenPort: 0, publicUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1"], cookieSecure: false, trustLoopbackProxy: false, backendsFile: join(dir, "none.json"), secretsRoot: join(dir, "s"), queueDir: join(dir, "q"), controlSocket: join(dir, "c.sock") }, { store });
  port = await gw.listen();
  store.createUser({ username: "sam", displayName: "Sam", passwordHash: await hashPassword(PW), role: "admin", mustChangePassword: false, backendRef: "u-0123456789" });
  store.createUser({ username: "jay", displayName: "Jay", passwordHash: await hashPassword(PW), role: "member", mustChangePassword: false, backendRef: "u-abcdef0123" });
});
after(async () => { await gw.close(); rmSync(dir, { recursive: true, force: true }); });

async function openPortal() {
  const base = `http://127.0.0.1:${port}`;
  const jar = new Map<string, string>();
  const jfetch = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", base);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const r = await fetch(new URL(url, base), { ...init, headers, redirect: "manual" });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv!.indexOf("="); const v = kv!.slice(i + 1); if (v) jar.set(kv!.slice(0, i), v); else jar.delete(kv!.slice(0, i)); }
    return r;
  };
  const html = await (await jfetch("/_pt/")).text();
  const js = await (await jfetch("/_pt/portal.js")).text();
  const errors: string[] = [];
  const dom = new JSDOM(html.replace(/<script[^>]*><\/script>/, ""), { url: base + "/_pt/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as unknown as Record<string, unknown> & Window;
  w.fetch = ((u: string, init?: RequestInit) => jfetch(u, init)) as never;
  w.confirm = () => true; w.alert = () => {}; w.prompt = () => "a temporary passphrase";
  (dom.window.HTMLDialogElement.prototype as unknown as { showModal: () => void }).showModal = function () { this.setAttribute("open", ""); };
  (dom.window.HTMLDialogElement.prototype as unknown as { close: () => void }).close = function () { this.removeAttribute("open"); };
  w.addEventListener("error", (e) => errors.push(String((e as ErrorEvent).message)));
  dom.window.eval(js);
  const settle = async (ms = 400) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond: () => boolean, ms = 5000) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 50)); };
  return { dom, doc: dom.window.document, settle, until, errors };
}
const setVal = (el: Element, v: string) => { (el as HTMLInputElement).value = v; };

test("login form renders (no JS errors), rejects a bad password, accepts a good one and shows My projects", async () => {
  const { doc, settle, until, errors } = await openPortal(); await settle();
  assert.ok(doc.querySelector("#u") && doc.querySelector("#p"), "login form present");
  setVal(doc.querySelector("#u")!, "sam"); setVal(doc.querySelector("#p")!, "not the password!!");
  doc.querySelector("form")!.dispatchEvent(new doc.defaultView!.Event("submit", { cancelable: true, bubbles: true }));
  await until(() => !!doc.querySelector(".err")?.textContent);
  assert.match(doc.querySelector(".err")!.textContent ?? "", /Incorrect username or password/);
  setVal(doc.querySelector("#p")!, PW);
  doc.querySelector("form")!.dispatchEvent(new doc.defaultView!.Event("submit", { cancelable: true, bubbles: true }));
  await until(() => (doc.body.textContent ?? "").includes("Administration"));
  const text = doc.body.textContent ?? "";
  assert.match(text, /My projects/); assert.match(text, /Shared with me/); assert.match(text, /@sam/);
  assert.match(text, /Administration/, "admin sees admin section");
  assert.deepEqual(errors, []);
});

test("a non-admin does not get admin UI; sign out returns to login", async () => {
  const { doc, settle, errors } = await openPortal(); await settle();
  setVal(doc.querySelector("#u")!, "jay"); setVal(doc.querySelector("#p")!, PW);
  doc.querySelector("form")!.dispatchEvent(new doc.defaultView!.Event("submit", { cancelable: true, bubbles: true })); await settle(800);
  assert.ok(!(doc.body.textContent ?? "").includes("Administration"));
  const signOut = [...doc.querySelectorAll("button")].find((b) => b.textContent === "Sign out")!;
  signOut.dispatchEvent(new doc.defaultView!.Event("click", { bubbles: true })); await settle(800);
  assert.ok(doc.querySelector("#u"), "back at login");
  assert.deepEqual(errors, []);
});

test("sharing UI: create a shared space, invite a user, list shows them; markup is injection-safe", async () => {
  const { doc, settle, errors } = await openPortal(); await settle();
  setVal(doc.querySelector("#u")!, "sam"); setVal(doc.querySelector("#p")!, PW);
  doc.querySelector("form")!.dispatchEvent(new doc.defaultView!.Event("submit", { cancelable: true, bubbles: true })); await settle(800);
  const nameInput = doc.querySelector('input[placeholder="e.g. Sam & Jay"]')!;
  setVal(nameInput, '<img src=x onerror="window.__xss=1">Team');
  nameInput.closest("form")!.dispatchEvent(new doc.defaultView!.Event("submit", { cancelable: true, bubbles: true })); await settle(800);
  assert.match(doc.body.textContent ?? "", /<img src=x onerror=/, "rendered as literal text");
  assert.equal(doc.querySelectorAll("img").length, 0, "no injected elements");
  assert.equal((doc.defaultView as unknown as { __xss?: number }).__xss, undefined);
  const manage = [...doc.querySelectorAll("button")].find((b) => b.textContent === "Manage access")!;
  manage.dispatchEvent(new doc.defaultView!.Event("click", { bubbles: true })); await settle(600);
  const dlg = doc.querySelector("dialog")!;
  const who = dlg.querySelector('input[placeholder="username"]')!; setVal(who, "jay");
  who.closest("form")!.dispatchEvent(new doc.defaultView!.Event("submit", { cancelable: true, bubbles: true })); await settle(800);
  assert.match(dlg.textContent ?? "", /@jay/);
  assert.deepEqual(errors, []);
});

test("apps & devices UI: create an app password (shown once, valid format), then revoke it", async () => {
  const { doc, settle, until, errors } = await openPortal(); await settle();
  setVal(doc.querySelector("#u")!, "sam"); setVal(doc.querySelector("#p")!, PW);
  doc.querySelector("form")!.dispatchEvent(new doc.defaultView!.Event("submit", { cancelable: true, bubbles: true }));
  await until(() => (doc.body.textContent ?? "").includes("Apps & devices"));
  const label = doc.querySelector('input[placeholder^="Name, e.g."]')!; setVal(label, "Sam's iPhone");
  label.closest("form")!.dispatchEvent(new doc.defaultView!.Event("submit", { cancelable: true, bubbles: true }));
  await until(() => !!doc.querySelector('input[readonly]'));
  const shown = (doc.querySelector('input[readonly]') as HTMLInputElement).value;
  assert.match(shown, /^pt_[A-Za-z0-9_-]{40,}$/); assert.match(doc.body.textContent ?? "", /will not be shown again/);
  const revoke = [...doc.querySelectorAll("button")].find((b) => b.textContent === "Revoke")!;
  revoke.dispatchEvent(new doc.defaultView!.Event("click", { bubbles: true }));
  await until(() => !doc.querySelector('input[readonly]') && ![...doc.querySelectorAll("button")].some((b) => b.textContent === "Revoke"));
  assert.ok(!(doc.body.textContent ?? "").includes(shown), "token gone from the page after revoke");
  assert.deepEqual(errors, []);
});
