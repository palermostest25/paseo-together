"use strict";
// Injected into the Paseo web UI for signed-in browser sessions. A slim edge tab opens a small panel to switch between
// your private space and shared spaces, or to start sharing with someone, without leaving the Paseo UI.
// It holds no secrets: it talks to the gateway's same-origin API with the signed-in session. Styled through the CSSOM (the page CSP forbids inline styles).
(() => {
  if (window.__ptDock) return;
  window.__ptDock = true;

  // Keep in sync with KEEP in portal.js (a test checks they match): Paseo's own personal preferences survive a space switch.
  const KEEP = new Set(["@paseo:app-settings", "@paseo:settings", "@paseo:settings-migrations", "@paseo:onboarding", "@paseo:changes-preferences",
    "@paseo:keyboard-shortcut-overrides", "@paseo:preferred-editor", "@paseo:sidebar-callout-dismissals", "@paseo:client-id-v1"]);
  async function wipeAppStorage() {
    try { for (const k of Object.keys(localStorage)) if (!KEEP.has(k)) localStorage.removeItem(k); sessionStorage.clear(); } catch { /* storage unavailable */ }
    try { if (window.indexedDB && indexedDB.databases) for (const d of await indexedDB.databases()) if (d.name) indexedDB.deleteDatabase(d.name); } catch { /* best effort */ }
    try { if (window.caches) for (const k of await caches.keys()) await caches.delete(k); } catch { /* best effort */ }
  }

  const dark = !window.matchMedia || !window.matchMedia("(prefers-color-scheme: light)").matches;
  const C = dark
    ? { bg: "#1b1d1c", fg: "#ececec", muted: "#9aa09d", line: "#2c2f2e", hover: "#262928", accent: "#20744A", accentFg: "#ffffff" }
    : { bg: "#ffffff", fg: "#1a1c1b", muted: "#5d6461", line: "#e3e6e4", hover: "#f1f3f2", accent: "#20744A", accentFg: "#ffffff" };
  const FONT = "ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif";

  function h(tag, props, ...kids) {
    const n = document.createElement(tag);
    const { style, ...rest } = props || {};
    if (style) Object.assign(n.style, style);
    for (const [k, v] of Object.entries(rest)) {
      if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : String(v));
    }
    for (const k of kids.flat()) if (k != null) n.append(k.nodeType ? k : document.createTextNode(String(k)));
    return n;
  }
  const rowStyle = { display: "flex", alignItems: "center", gap: "10px", width: "100%", boxSizing: "border-box", padding: "9px 12px", border: "0", background: "transparent", color: C.fg, font: `500 14px ${FONT}`, textAlign: "left", cursor: "pointer", borderRadius: "8px", textDecoration: "none" };
  const hover = (n) => { n.addEventListener("mouseenter", () => { if (!n.disabled) n.style.background = C.hover; }); n.addEventListener("mouseleave", () => { n.style.background = "transparent"; }); return n; };

  let csrf = "", me = null, panel = null, tab = null;
  async function api(method, path, body) {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET") headers["x-pt-csrf"] = csrf;
    const r = await fetch("/_pt/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
    let j = {}; try { j = await r.json(); } catch { /* no body */ }
    if (!r.ok) throw new Error(j.error || "Something went wrong.");
    return j;
  }
  const load = async () => { me = await api("GET", "/me"); csrf = me.csrf; };
  async function switchTo(id) {
    await api("POST", "/spaces/open", { spaceId: id });
    await wipeAppStorage();
    location.reload();
  }

  function close() { if (panel) { panel.remove(); panel = null; } if (tab) tab.setAttribute("aria-expanded", "false"); document.removeEventListener("keydown", onKey, true); document.removeEventListener("pointerdown", onOutside, true); }
  const onKey = (e) => { if (e.key === "Escape") { close(); tab && tab.focus(); } };
  const onOutside = (e) => { if (panel && !panel.contains(e.target) && !tab.contains(e.target)) close(); };

  function spaceLabel(s) { return s.kind === "personal" ? "Private" : (s.owner && s.role !== "owner" ? "Shared · " + s.owner : "Shared"); }

  function render(body, note) {
    const items = me.spaces.filter((s) => s.kind !== "archived").map((s) => {
      const b = hover(h("button", { type: "button", role: "menuitemradio", "aria-checked": s.active ? "true" : "false", disabled: !s.ready && !s.active, style: rowStyle,
        onclick: async () => { if (s.active) return close(); b.disabled = true; try { await switchTo(s.id); } catch (e) { b.disabled = false; render(body, e.message); } } },
        h("span", { style: { width: "16px", color: C.accent, fontWeight: "700" } }, s.active ? "✓" : ""),
        h("span", { style: { flex: "1", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, s.name),
        h("span", { style: { color: C.muted, font: `400 12px ${FONT}` } }, s.ready ? spaceLabel(s) : "Preparing…")));
      return b;
    });
    const create = hover(h("button", { type: "button", style: rowStyle, onclick: () => renderCreate(body) }, h("span", { style: { width: "16px", color: C.accent, fontWeight: "700" } }, "+"), "Share with someone…"));
    const portal = hover(h("a", { href: "/_pt/", style: { ...rowStyle, color: C.muted, font: `400 13px ${FONT}` } }, h("span", { style: { width: "16px" } }), "Account, apps & admin"));
    body.replaceChildren(...[
      h("div", { style: { padding: "4px 12px 8px", color: C.muted, font: `600 11px ${FONT}`, letterSpacing: ".06em", textTransform: "uppercase" } }, "Where you're working"),
      h("div", { role: "menu" }, items), h("div", { style: { height: "1px", background: C.line, margin: "6px 0" } }), create, portal,
      note ? h("p", { role: "alert", style: { margin: "6px 12px 2px", color: "#e5484d", font: `400 12px ${FONT}` } }, note) : null].filter(Boolean));
  }

  function renderCreate(body) {
    const name = h("input", { type: "text", maxlength: "60", "aria-label": "Name", placeholder: "Name, e.g. Me & Jay", style: inputStyle() });
    const who = h("input", { type: "text", maxlength: "24", autocapitalize: "none", autocomplete: "off", "aria-label": "Their username", placeholder: "Their username, e.g. jay", style: inputStyle() });
    const status = h("p", { role: "status", style: { margin: "6px 0 0", color: C.muted, font: `400 12px ${FONT}` } });
    const go = h("button", { type: "submit", style: { ...rowStyle, width: "auto", justifyContent: "center", background: C.accent, color: C.accentFg, fontWeight: "600" } }, "Create and switch");
    const back = hover(h("button", { type: "button", style: { ...rowStyle, width: "auto", color: C.muted }, onclick: () => render(body) }, "Back"));
    const form = h("form", { style: { padding: "4px 12px 8px", display: "grid", gap: "8px" }, onsubmit: async (e) => {
      e.preventDefault(); go.disabled = true; status.style.color = C.muted;
      try {
        const nm = name.value.trim() || "Shared"; const u = who.value.trim().replace(/^@/, "").toLowerCase();
        if (!u) throw new Error("Type their username.");
        status.textContent = "Creating…";
        const { id } = await api("POST", "/spaces", { name: nm });
        await api("POST", "/spaces/" + id + "/members", { username: u, role: "editor" });
        status.textContent = "Setting up your shared space (a few seconds)…";
        for (let i = 0; i < 45; i++) { await load(); const s = me.spaces.find((x) => x.id === id); if (s && s.ready) return void (await switchTo(id)); await new Promise((r) => setTimeout(r, 1500)); }
        throw new Error("It is still being prepared. Try again from this menu in a moment.");
      } catch (err) { status.style.color = "#e5484d"; status.textContent = err.message; go.disabled = false; }
    } },
      h("p", { style: { margin: "0", color: C.muted, font: `400 12px ${FONT}` } }, "Everything inside a shared space is visible to everyone in it. Your private space stays private."),
      name, who, h("div", { style: { display: "flex", gap: "8px" } }, go, back), status);
    body.replaceChildren(h("div", { style: { padding: "4px 12px 8px", color: C.muted, font: `600 11px ${FONT}`, letterSpacing: ".06em", textTransform: "uppercase" } }, "New shared space"), form);
    who.focus();
  }
  function inputStyle() { return { width: "100%", boxSizing: "border-box", padding: "9px 10px", borderRadius: "8px", border: `1px solid ${C.line}`, background: "transparent", color: C.fg, font: `400 14px ${FONT}` }; }

  // Team mode: one shared Paseo; this panel chooses who sees each project.
  function projectEditor(body, team, project) {
    const boxes = team.people.map((u) => ({ u, box: h("input", { type: "checkbox", checked: project.members.includes(u.id), style: { margin: "0", accentColor: C.accent } }) }));
    const status = h("p", { role: "status", style: { margin: "4px 12px", color: C.muted, font: `400 12px ${FONT}` } });
    for (const { box } of boxes) box.addEventListener("change", async () => {
      const userIds = boxes.filter((b) => b.box.checked).map((b) => b.u.id);
      status.style.color = C.muted; status.textContent = "Saving…";
      try {
        await api("POST", "/team/share", { root: project.root, userIds });
        project.members = userIds; status.textContent = "Saved.";
        if (!userIds.includes(team.me)) location.assign("/");
      } catch (e) { box.checked = !box.checked; status.style.color = "#e5484d"; status.textContent = e.message; }
    });
    return h("div", {}, h("div", { style: { padding: "2px 12px 4px", font: `600 14px ${FONT}`, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: project.root }, project.name),
      boxes.map(({ u, box }) => hover(h("label", { style: rowStyle }, box, h("span", { style: { flex: "1" } }, u.displayName || u.username), h("span", { style: { color: C.muted, font: `400 12px ${FONT}` } }, u.id === team.me ? "you" : "@" + u.username)))), status);
  }
  const heading = (t) => h("div", { style: { padding: "4px 12px 8px", color: C.muted, font: `600 11px ${FONT}`, letterSpacing: ".06em", textTransform: "uppercase" } }, t);
  const rule = () => h("div", { style: { height: "1px", background: C.line, margin: "6px 0" } });
  function renderTeam(body, team) {
    const current = team.projects.find((p) => p.root === team.current);
    const others = team.projects.filter((p) => p !== current);
    const slot = h("div", {});
    if (current) slot.append(projectEditor(body, team, current));
    else slot.append(h("p", { style: { margin: "0 12px 6px", color: C.muted, font: `400 13px ${FONT}` } }, team.projects.length ? "Open a project (or pick one below) to choose who can see it." : "No projects yet. Add one in Paseo; it will be yours until you share it."));
    const list = others.map((p) => hover(h("button", { type: "button", style: rowStyle, onclick: () => { body.replaceChildren(heading("Who can see it"), projectEditor(body, team, p), rule(), hover(h("button", { type: "button", style: { ...rowStyle, color: C.muted }, onclick: () => renderTeam(body, team) }, "Back"))); } },
      h("span", { style: { flex: "1", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, p.name), h("span", { style: { color: C.muted, font: `400 12px ${FONT}` } }, p.members.length > 1 ? "shared" : "only " + (p.members[0] === team.me ? "you" : "them")))));
    body.replaceChildren(...[heading(current ? "Share this project" : "Your projects"), slot, list.length ? rule() : null, list.length && current ? heading("Other projects") : null, h("div", { style: { maxHeight: "32vh", overflow: "auto" } }, list), rule(),
      hover(h("a", { href: "/_pt/", style: { ...rowStyle, color: C.muted, font: `400 13px ${FONT}` } }, "Account, apps & admin"))].filter(Boolean));
  }
  async function teamState() {
    const ws = /\/workspace\/([^/?#]+)/.exec(location.pathname);
    return api("GET", "/team" + (ws ? "?workspace=" + encodeURIComponent(decodeURIComponent(ws[1])) : ""));
  }

  async function open() {
    if (panel) return close();
    tab.setAttribute("aria-expanded", "true");
    const body = h("div", { style: { padding: "8px 4px" } }, h("p", { style: { margin: "8px 12px", color: C.muted, font: `400 13px ${FONT}` } }, "Loading…"));
    panel = h("div", { role: "dialog", "aria-label": "Paseo Together", style: { position: "fixed", right: "34px", top: "30%", width: "300px", maxWidth: "calc(100vw - 48px)", maxHeight: "70vh", overflow: "auto", zIndex: "2147483001",
      background: C.bg, color: C.fg, border: `1px solid ${C.line}`, borderRadius: "12px", boxShadow: "0 12px 40px rgba(0,0,0,.4)", fontFamily: FONT } }, body);
    document.body.appendChild(panel);
    panel.setAttribute("tabindex", "-1"); panel.style.outline = "none"; panel.focus(); // keys go to the panel first, so the app's own shortcuts cannot swallow Escape
    panel.addEventListener("keydown", onKey);
    document.addEventListener("keydown", onKey, true); document.addEventListener("pointerdown", onOutside, true);
    try { await load(); if (me.team) renderTeam(body, await teamState()); else render(body); } catch (e) { body.replaceChildren(h("p", { style: { margin: "8px 12px", color: "#e5484d", font: `400 13px ${FONT}` } }, "Could not load: " + e.message), hover(h("a", { href: "/_pt/", style: rowStyle }, "Open account page"))); }
  }

  tab = h("button", { type: "button", title: "Paseo Together: share projects, account", "aria-label": "Paseo Together: share projects, account", "aria-haspopup": "dialog", "aria-expanded": "false", onclick: open,
    style: { position: "fixed", right: "0", top: "38%", zIndex: "2147483000", width: "22px", height: "44px", borderRadius: "10px 0 0 10px", border: "0", padding: "0", display: "flex", alignItems: "center", justifyContent: "center",
      background: "#20744A", color: "#fff", font: `700 13px ${FONT}`, cursor: "pointer", boxShadow: "0 2px 10px rgba(0,0,0,.35)", opacity: ".5", transition: "opacity .15s, width .15s" } }, "P");
  const on = () => { tab.style.opacity = "1"; tab.style.width = "28px"; };
  const off = () => { tab.style.opacity = ".5"; tab.style.width = "22px"; };
  tab.addEventListener("mouseenter", on); tab.addEventListener("mouseleave", off); tab.addEventListener("focus", on); tab.addEventListener("blur", off);
  (document.body || document.documentElement).appendChild(tab);
})();
