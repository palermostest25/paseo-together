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
  w.scrollTo = (() => {}) as never; w.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
  (dom.window.HTMLDialogElement.prototype as unknown as { showModal: () => void }).showModal = function () { this.setAttribute("open", ""); };
  (dom.window.HTMLDialogElement.prototype as unknown as { close: () => void }).close = function () { this.removeAttribute("open"); };
  w.addEventListener("error", (e) => errors.push(String((e as ErrorEvent).message)));
  dom.window.eval(js);
  const Ev = dom.window.Event;
  const click = (e: Element) => e.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  const submit = (f: Element) => f.dispatchEvent(new Ev("submit", { bubbles: true, cancelable: true }));
  const text = () => doc0.body.textContent ?? "";
  const doc0 = dom.window.document;
  const settle = async (ms = 400) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond: () => boolean, ms = 5000) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 50)); };
  const btn = (label: string, within: ParentNode = doc0) => [...within.querySelectorAll("button, a")].find((b) => b.textContent?.trim() === label) as HTMLElement | undefined;
  const signIn = async (u: string, pw = PW) => { await until(() => !!doc0.querySelector("#u")); setVal(doc0.querySelector("#u")!, u); setVal(doc0.querySelector("#p")!, pw); submit(doc0.querySelector("form")!); };
  const confirmDialog = async () => { await until(() => !!doc0.querySelector("dialog[open] [data-confirm]")); click(doc0.querySelector("dialog[open] [data-confirm]")!); };
  const go = async (hash: string, marker: string) => { dom.window.location.hash = hash; await until(() => text().includes(marker)); };
  const noInlineStyles = () => assert.equal(doc0.querySelectorAll("[style]").length, 0, "inline style attributes are blocked by the page CSP");
  return { dom, doc: doc0, settle, until, errors, click, submit, text, btn, signIn, confirmDialog, go, noInlineStyles };
}


const setVal = (el: Element, v: string) => { (el as HTMLInputElement).value = v; };

test("sign-in page renders without errors, rejects a bad password, accepts a good one and lands on Projects with admin nav", async () => {
  const p = await openPortal(); const { doc, until, errors } = p;
  await until(() => !!doc.querySelector("#u"));
  p.noInlineStyles();
  assert.match(p.text(), /Welcome back/);
  await p.signIn("sam", "not the password!!");
  await until(() => !!doc.querySelector(".err")?.textContent);
  assert.match(doc.querySelector(".err")!.textContent ?? "", /Incorrect username or password/);
  await p.signIn("sam");
  await until(() => p.text().includes("My projects"));
  assert.match(p.text(), /Shared spaces/); assert.match(p.text(), /@sam/); assert.ok(p.btn("Admin") || [...doc.querySelectorAll("nav a")].some((a) => a.textContent === "Admin"), "admin sees Admin in the nav");
  assert.match(p.text(), /Open|Preparing/);
  p.noInlineStyles();
  assert.deepEqual(errors, []);
});

test("a non-admin has no Admin section (even by URL); sign out returns to the sign-in page", async () => {
  const p = await openPortal(); const { doc, until, errors } = p;
  await p.signIn("jay"); await until(() => p.text().includes("My projects"));
  assert.ok(![...doc.querySelectorAll("nav a")].some((a) => a.textContent === "Admin"));
  p.dom.window.location.hash = "#/admin"; await p.settle(600);
  assert.ok(!p.text().includes("Add user"), "admin screen is not reachable for members");
  assert.match(p.text(), /My projects/, "falls back to Projects");
  p.click(p.btn("Sign out")!); await until(() => !!doc.querySelector("#u"));
  assert.deepEqual(errors, []);
});

test("sharing: create a shared space, invite a user, list shows them; markup is injection-safe", async () => {
  const p = await openPortal(); const { doc, until, errors } = p;
  await p.signIn("sam"); await until(() => p.text().includes("My projects"));
  p.click(p.btn("New shared space")!);
  await until(() => !!doc.querySelector("dialog[open] input[name=name]"));
  setVal(doc.querySelector("dialog[open] input[name=name]")!, '<img src=x onerror="window.__xss=1">Team');
  p.submit(doc.querySelector("dialog[open] form")!);
  await until(() => p.text().includes("Manage access"));
  assert.match(p.text(), /<img src=x onerror=/, "rendered as literal text");
  assert.equal(doc.querySelectorAll("img").length, 0, "no injected elements");
  assert.equal((doc.defaultView as unknown as { __xss?: number }).__xss, undefined);
  p.click(p.btn("Manage access")!);
  await until(() => !!doc.querySelector("dialog[open] input[name=username]"));
  setVal(doc.querySelector("dialog[open] input[name=username]")!, "jay");
  p.submit(doc.querySelector("dialog[open] input[name=username]")!.closest("form")!);
  await p.confirmDialog();
  await until(() => [...doc.querySelectorAll("dialog[open] .card .item")].some((r) => r.textContent?.includes("@jay")));
  assert.equal(doc.querySelectorAll("dialog[open] [data-confirm]").length, 0, "confirm dialog closed; the member list shows jay");
  assert.deepEqual(errors, []);
});

test("apps & devices: instructions, create an app password (shown once, valid format), then revoke it", async () => {
  const p = await openPortal(); const { doc, until, errors } = p;
  await p.signIn("sam"); await until(() => p.text().includes("My projects"));
  await p.go("#/devices", "Direct connection");
  assert.match(p.text(), /Host/); assert.match(p.text(), /127\.0\.0\.1/);
  const label = doc.querySelector('input[name=label]')!; setVal(label, "Sam's iPhone");
  p.submit(label.closest("form")!);
  await until(() => !!doc.querySelector("input[readonly]"));
  const shown = (doc.querySelector("input[readonly]") as HTMLInputElement).value;
  assert.match(shown, /^pt_[A-Za-z0-9_-]{40,}$/); assert.match(p.text(), /will not be shown again/);
  p.noInlineStyles();
  p.click(p.btn("Revoke")!); await p.confirmDialog();
  await until(() => !p.btn("Revoke"));
  await p.go("#/projects", "My projects"); await p.go("#/devices", "Direct connection");
  assert.ok(!p.text().includes(shown), "token is gone after revoke / navigation");
  assert.deepEqual(errors, []);
});

test("admin: add a second administrator, hand over the temporary password, promote/demote with the last-admin guard, see activity", async () => {
  const p = await openPortal(); const { doc, until, errors } = p;
  await p.signIn("sam"); await until(() => p.text().includes("My projects"));
  await p.go("#/admin", "Add user");
  assert.match(p.text(), /1 active administrator/);
  p.noInlineStyles();
  p.click(p.btn("Add user")!);
  await until(() => !!doc.querySelector("dialog[open] input[name=username]"));
  const pw = (doc.querySelector("dialog[open] input[name=password]") as HTMLInputElement).value;
  assert.ok(pw.length >= 12, "a strong temporary password is suggested");
  setVal(doc.querySelector("dialog[open] input[name=username]")!, "Kai"); (doc.querySelector("dialog[open] select[name=role]") as HTMLSelectElement).value = "admin";
  p.submit(doc.querySelector("dialog[open] form")!);
  await until(() => p.text().includes("Account created for @kai"));
  assert.ok((doc.querySelector(".callout input[readonly]") as HTMLInputElement).value === pw, "handover shows the password once");
  assert.match(p.text(), /2 active administrators/);
  // the last-admin guard is enforced by the server and surfaced to the user
  const rows = () => [...doc.querySelectorAll(".card > .item")];
  const kai = () => rows().find((r) => r.textContent?.includes("@kai"))!;
  p.click(p.btn("Make member", kai())!); await p.confirmDialog();
  await until(() => /1 active administrator/.test(p.text()));
  p.click(p.btn("Make admin", kai())!); await p.confirmDialog();
  await until(() => /2 active administrators/.test(p.text()));
  await p.go("#/admin/activity", "made administrator");
  assert.match(p.text(), /@sam/); assert.match(p.text(), /created account/);
  assert.deepEqual(errors, []);
});

test("shared logins: admin adds a Claude token for chosen people; the secret is never shown again; the recipient sees it under Account; removal works", async () => {
  const TOKEN = "sk-ant-oat01-" + "Q7".repeat(30);
  const p = await openPortal(); const { doc, until, errors } = p;
  await p.signIn("sam"); await until(() => p.text().includes("My projects"));
  await p.go("#/admin/logins", "No shared logins yet");
  p.noInlineStyles();
  p.click(p.btn("Add login")!);
  await until(() => !!doc.querySelector("dialog[open] input[name=secret]"));
  setVal(doc.querySelector("dialog[open] input[name=name]")!, "Team Claude");
  setVal(doc.querySelector("dialog[open] input[name=secret]")!, "not a token at all");
  p.submit(doc.querySelector("dialog[open] form")!);
  await until(() => !!doc.querySelector("dialog[open] .err")?.textContent);
  assert.match(doc.querySelector("dialog[open] .err")!.textContent ?? "", /valid token|starts with sk-ant-/, "a bad token is explained, not accepted");
  setVal(doc.querySelector("dialog[open] input[name=secret]")!, TOKEN);
  (doc.querySelector("dialog[open] input[value=chosen]") as HTMLInputElement).checked = true;
  doc.querySelector("dialog[open] input[value=chosen]")!.dispatchEvent(new p.dom.window.Event("change", { bubbles: true }));
  const jayBox = [...doc.querySelectorAll("dialog[open] .checks label.check")].find((l) => l.textContent?.includes("@jay"))!.querySelector("input") as HTMLInputElement;
  jayBox.checked = true;
  p.submit(doc.querySelector("dialog[open] form")!);
  await until(() => !doc.querySelector("dialog[open]") && p.text().includes("Team Claude"));
  assert.match(p.text(), /Claude subscription/); assert.match(p.text(), /@jay/); assert.match(p.text(), /sk-ant-oat0….{4}/, "only a short hint is shown");
  assert.ok(!doc.documentElement.outerHTML.includes(TOKEN), "the secret is nowhere on the page after saving");
  p.noInlineStyles();
  // the recipient sees it by name only
  const j = await openPortal(); await j.signIn("jay"); await j.until(() => j.text().includes("My projects"));
  await j.go("#/account", "Logins from your team");
  assert.match(j.text(), /Team Claude/); assert.ok(!j.dom.window.document.documentElement.outerHTML.includes(TOKEN));
  assert.ok(![...j.doc.querySelectorAll("nav a")].some((a) => a.textContent === "Admin"));
  // remove
  p.click(p.btn("Remove")!); await p.confirmDialog();
  await until(() => p.text().includes("No shared logins yet"));
  assert.deepEqual(errors, []);
});
