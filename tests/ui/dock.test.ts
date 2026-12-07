// jsdom test of the REAL dock.js (the in-app space switcher) against the REAL gateway.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const keys = (file: string) => new Set([...readFileSync(new URL(`../../gateway/portal/${file}`, import.meta.url), "utf8").matchAll(/"(@paseo:[a-z0-9-]+)"/g)].map((m) => m[1]!));

test("the dock keeps exactly the same Paseo preferences as the portal when it clears storage on a space switch", () => {
  const dock = keys("dock.js"), portal = keys("portal.js");
  assert.ok(dock.size >= 8);
  assert.deepEqual([...dock].sort(), [...portal].sort());
});

test("the dock opens a switcher listing spaces, marks the current one, links to the account page, closes on Escape", async () => {
  const js = readFileSync(new URL("../../gateway/portal/dock.js", import.meta.url), "utf8");
  const dom = new JSDOM("<!doctype html><body><div id=app>Paseo</div></body>", { url: "http://localhost/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as unknown as Record<string, unknown> & Window;
  const me = { csrf: "c", spaces: [{ id: 1, name: "Sam", kind: "personal", role: "owner", ready: true, owner: "sam", active: true }, { id: 2, name: "Sam & Jay", kind: "shared", role: "owner", ready: true, owner: "sam", active: false }, { id: 3, name: "Other", kind: "shared", role: "editor", ready: false, owner: "jay", active: false }] };
  const calls: string[] = [];
  w.fetch = (async (u: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${u}`); return new Response(JSON.stringify(u.endsWith("/me") ? me : { ok: true }), { status: 200, headers: { "content-type": "application/json" } }); }) as never;
  w.matchMedia = (() => ({ matches: false })) as never;
  dom.window.eval(js);
  const doc = dom.window.document;
  const tab = doc.querySelector('button[aria-label^="Paseo Together"]') as HTMLElement;
  assert.ok(tab, "edge tab present");
  tab.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  for (let i = 0; i < 40 && !doc.querySelector("[role=menuitemradio]"); i++) await new Promise((r) => setTimeout(r, 25));
  const items = [...doc.querySelectorAll("[role=menuitemradio]")] as HTMLButtonElement[];
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => i.getAttribute("aria-checked")), ["true", "false", "false"]);
  assert.match(items[0]!.textContent!, /Sam.*Private/);
  assert.match(items[1]!.textContent!, /Sam & Jay.*Shared/);
  assert.equal(items[2]!.disabled, true, "a space that is still being prepared cannot be opened");
  assert.match(items[2]!.textContent!, /Preparing/);
  assert.ok(doc.querySelector('[role=dialog] a[href="/_pt/"]'));
  assert.ok(doc.body.textContent!.includes("Share with someone"));
  assert.ok(!doc.body.textContent!.includes("null"), "no stray null text");
  // choosing another space asks the gateway to switch (the page reload itself is a browser matter)
  items[1]!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  for (let i = 0; i < 40 && !calls.some((c) => c.includes("/spaces/open")); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(calls.includes("POST /_pt/api/spaces/open"));
  doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(doc.querySelector("[role=dialog]"), null);
});
