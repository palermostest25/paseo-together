"use strict";
// Paseo Together portal. Plain JS, no dependencies. Everything is built with textContent / DOM nodes (never innerHTML),
// and no inline styles are used (the page's CSP forbids them).
(() => {
  const root = document.getElementById("app");
  const toasts = document.getElementById("toasts");
  let csrf = "";
  let me = null;
  let pollTimer = null;
  let renderToken = 0;
  let lastRoute = "";
  let handover = null; // { title, username, password } shown once after creating a user / resetting a password

  // ---------- tiny DOM helpers ----------
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  };
  const SVG = "http://www.w3.org/2000/svg";
  const ICONS = {
    folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
    phone: "M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2",
    github: "M9 19c-4 1.5-4-2-6-2m12 4v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12 12 0 0 0-6.2 0C6.500 2.800 5.400 3.100 5.400 3.100a4.200 4.200 0 0 0-.1 3.200A4.600 4.600 0 0 0 4 9.500c0 4.600 2.700 5.700 5.500 6-.6.600-.6 1.200-.5 2V21",
    user: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    shield: "M12 3l8 3v6c0 4.500-3.400 8.300-8 9-4.600-.7-8-4.500-8-9V6z",
  };
  const icon = (name) => {
    const s = document.createElementNS(SVG, "svg");
    s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(SVG, "path"); p.setAttribute("d", ICONS[name]); s.append(p);
    return s;
  };
  const initial = (s) => (String(s || "?").trim()[0] || "?").toUpperCase();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  function toast(msg, bad) {
    const t = el("div", { class: "toast" + (bad ? " bad" : "") }, msg);
    toasts.append(t);
    setTimeout(() => t.remove(), bad ? 6000 : 3200);
  }
  async function copy(text, what) {
    try { await navigator.clipboard.writeText(text); toast((what || "Copied") + " copied"); }
    catch { toast("Press and hold to copy", true); }
  }
  function ago(ms) {
    if (!ms) return "never";
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 45) return "just now";
    const units = [["minute", 60], ["hour", 3600], ["day", 86400], ["month", 2592000], ["year", 31536000]];
    let best = ["minute", 60];
    for (const u of units) if (s >= u[1]) best = u;
    const n = Math.max(1, Math.round(s / best[1]));
    return n + " " + best[0] + (n === 1 ? "" : "s") + " ago";
  }

  // The Paseo web UI keeps its host list and caches in this origin's browser storage, keyed by daemon identity. Clear those on
  // sign-in, sign-out and space switches, so the next person on a shared browser never sees the previous user's cache and each space
  // gets its own identity. Personal preferences (theme, setup progress, shortcuts) are kept. Anything not on the keep-list is cleared.
  // Paseo re-registers itself automatically on the next load.
  const KEEP = new Set(["@paseo:app-settings", "@paseo:settings", "@paseo:settings-migrations", "@paseo:onboarding", "@paseo:changes-preferences",
    "@paseo:keyboard-shortcut-overrides", "@paseo:preferred-editor", "@paseo:sidebar-callout-dismissals", "@paseo:client-id-v1"]);
  async function wipeAppStorage() {
    try {
      for (const k of Object.keys(localStorage)) if (!KEEP.has(k)) localStorage.removeItem(k);
      sessionStorage.clear();
    } catch { /* storage unavailable */ }
    try { if (window.indexedDB && indexedDB.databases) for (const d of await indexedDB.databases()) if (d.name) indexedDB.deleteDatabase(d.name); } catch { /* best effort */ }
    try { if (window.caches) for (const k of await caches.keys()) await caches.delete(k); } catch { /* best effort */ }
  }

  // ---------- API ----------
  async function api(method, path, body) {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET") headers["x-pt-csrf"] = csrf;
    const r = await fetch("/_pt/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
    let data = {};
    try { data = await r.json(); } catch { /* empty body */ }
    if (!r.ok) {
      const e = new Error(data.error || "Something went wrong (" + r.status + ")");
      e.status = r.status; e.isLogin = path === "/login";
      throw e;
    }
    return data;
  }
  // Wrap a click/submit handler: shows errors (inline box and toast), sends the user back to sign-in if the session ended.
  const act = (fn, box) => async (ev) => {
    if (ev && ev.preventDefault) ev.preventDefault();
    if (box) box.textContent = "";
    const btn = ev && ev.currentTarget && ev.currentTarget.matches && ev.currentTarget.matches("button") ? ev.currentTarget : null;
    if (btn) btn.disabled = true;
    try { await fn(); }
    catch (e) {
      if (e.status === 401 && !e.isLogin) { await boot(); return; }
      if (box) box.textContent = e.message; else toast(e.message, true);
    } finally { if (btn && btn.isConnected) btn.disabled = false; }
  };

  // ---------- themed dialogs ----------
  // ask({ title, body, ok, danger, fields:[{name,label,type,placeholder,value,hint,required,minlength,autocomplete}] }) -> values | null
  function ask(opts) {
    return new Promise((resolve) => {
      const dlg = el("dialog");
      const err = el("p", { class: "err", role: "alert" });
      const inputs = (opts.fields || []).map((f) => ({ f, input: el(f.type === "select" ? "select" : "input", { name: f.name, type: f.type === "select" ? null : f.type || "text", placeholder: f.placeholder || "", value: f.value || "", required: f.required !== false, minlength: f.minlength, maxlength: f.maxlength, autocomplete: f.autocomplete || "off", autocapitalize: "none", spellcheck: "false" }, ...(f.options || []).map((o) => el("option", { value: o[0] }, o[1]))) }));
      const finish = (v) => { if (dlg.open) dlg.close(); dlg.remove(); resolve(v); };
      const cancel = el("button", { type: "button", class: "btn", "data-cancel": "" }, opts.cancel || "Cancel");
      const ok = el("button", { type: "submit", class: "btn " + (opts.danger ? "danger solid" : "primary"), "data-confirm": "" }, opts.ok || "Continue");
      const form = el("form", { onsubmit: async (ev) => {
        ev.preventDefault();
        const values = {}; for (const { f, input } of inputs) values[f.name] = input.value;
        if (opts.validate) { const m = await opts.validate(values); if (m) { err.textContent = m; return; } }
        if (opts.run) { ok.disabled = true; try { await opts.run(values); } catch (e) { err.textContent = e.message; ok.disabled = false; return; } }
        finish(values);
      } },
        el("h3", {}, opts.title),
        opts.body ? el("p", {}, opts.body) : null,
        ...inputs.map(({ f, input }) => [el("label", {}, f.label), input, f.hint ? el("p", { class: "field-hint" }, f.hint) : null]),
        err,
        el("div", { class: "foot" }, cancel, ok));
      cancel.addEventListener("click", () => finish(null));
      dlg.addEventListener("cancel", (ev) => { ev.preventDefault(); finish(null); });
      dlg.append(el("div", { class: "dlg" }, form));
      document.body.append(dlg); dlg.showModal();
      const first = inputs[0] && inputs[0].input; if (first) first.focus();
    });
  }
  const confirmAsk = (title, body, ok, danger) => ask({ title, body, ok, danger: danger !== false }).then((v) => v !== null);

  // ---------- sign-in ----------
  function authShell(...kids) {
    root.replaceChildren(el("div", { class: "auth" }, el("div", { class: "auth-card" },
      el("div", { class: "brand" }, el("span", { class: "mark" }, "P"), "Paseo Together"), ...kids)));
  }
  function loginView() {
    document.title = "Sign in · Paseo Together";
    const err = el("p", { class: "err", role: "alert" });
    const u = el("input", { id: "u", name: "username", autocomplete: "username", autocapitalize: "none", autocorrect: "off", spellcheck: "false", required: true, autofocus: true });
    const p = el("input", { id: "p", name: "password", type: "password", autocomplete: "current-password", required: true });
    const f = el("form", { onsubmit: act(async () => {
      const r = await api("POST", "/login", { username: u.value, password: p.value });
      p.value = ""; csrf = r.csrf; await wipeAppStorage();
      if (!location.pathname.startsWith("/_pt")) { location.reload(); return; }
      await boot();
    }, err) },
      el("label", { for: "u" }, "Username"), u,
      el("label", { for: "p" }, "Password"), p, err,
      el("button", { class: "btn primary block", type: "submit" }, "Sign in"));
    authShell(el("h1", {}, "Welcome back"), el("p", { class: "lead" }, "Sign in to your projects."), el("div", { class: "card" }, f),
      el("p", { class: "foot-note" }, "Need an account? Ask your administrator."));
  }

  function forcedPasswordView() {
    document.title = "Choose a password · Paseo Together";
    const err = el("p", { class: "err", role: "alert" });
    const c = el("input", { id: "cur", type: "password", autocomplete: "current-password", required: true });
    const n = el("input", { id: "new", type: "password", autocomplete: "new-password", required: true, minlength: 12 });
    authShell(el("h1", {}, "Choose your password"), el("p", { class: "lead" }, "Your administrator gave you a temporary password. Pick your own: 12+ characters, a passphrase is perfect."),
      el("div", { class: "card" }, el("form", { onsubmit: act(async () => {
        await api("POST", "/password", { current: c.value, next: n.value });
        c.value = n.value = ""; await boot();
      }, err),
      },
        el("label", { for: "cur" }, "Temporary password"), c, el("label", { for: "new" }, "New password"), n, err,
        el("button", { class: "btn primary block", type: "submit" }, "Save and continue"))));
  }

  // ---------- shell ----------
  const NAV = [
    ["projects", "Projects", "folder"],
    ["devices", "Apps", "phone"],
    ["github", "GitHub", "github"],
    ["account", "Account", "user"],
  ];
  function route() {
    const h = (location.hash || "").replace(/^#\/?/, "");
    const [page, sub] = h.split("/");
    const known = NAV.map((n) => n[0]).concat(me && me.user.role === "admin" ? ["admin"] : []);
    return { page: known.includes(page) ? page : "projects", sub: sub || "" };
  }
  function shell(current, content) {
    const items = NAV.filter(([key]) => !(me.team && key === "github")); // team mode: GitHub is whatever the shared Paseo is signed in to
    if (me.user.role === "admin") items.push(["admin", "Admin", "shield"]);
    const nav = el("nav", { class: "nav", "aria-label": "Sections" }, items.map(([key, label, ic]) =>
      el("a", { href: "#/" + key, ...(key === current ? { "aria-current": "page" } : {}) }, icon(ic), el("span", {}, label))));
    const side = el("aside", { class: "side" },
      el("div", { class: "brand" }, el("span", { class: "mark" }, "P"), "Paseo Together"),
      el("a", { class: "backlink", href: "/", title: "Go back to Paseo (your open space)" }, "← Back to Paseo"), nav,
      el("div", { class: "me" }, el("span", { class: "avatar" }, initial(me.user.displayName || me.user.username)),
        el("div", { class: "who" }, el("b", {}, me.user.displayName || me.user.username), el("span", { class: "muted small" }, "@" + me.user.username)),
        el("button", { class: "btn ghost sm", onclick: act(signOut) }, "Sign out")));
    root.replaceChildren(el("div", { class: "shell" }, side, el("main", { class: "main" },
      el("div", { class: "mtop" }, el("a", { class: "backlink", href: "/" }, "← Paseo"), el("span", { class: "avatar" }, initial(me.user.displayName || me.user.username))),
      el("div", { class: "page" }, content))));
  }
  async function signOut() { try { await api("POST", "/logout", {}); } catch { /* already out */ } await wipeAppStorage(); csrf = ""; me = null; handover = null; await boot(); }
  const head = (title, sub, right) => el("div", { class: "page-head" }, el("div", {}, el("h1", {}, title), sub ? el("p", {}, sub) : null), right || null);

  // ---------- projects ----------
  function membersDialog(space) {
    const dlg = el("dialog"); const list = el("div", { class: "card" }); const err = el("p", { class: "err", role: "alert" });
    const close = () => { if (dlg.open) dlg.close(); dlg.remove(); };
    const reload = async () => {
      const { members } = await api("GET", "/spaces/" + space.id + "/members");
      list.replaceChildren(...members.map((m) => {
        const self = m.userId === me.user.id;
        return el("div", { class: "item" }, el("span", { class: "avatar" }, initial(m.displayName)),
          el("div", { class: "grow" }, el("div", { class: "title" }, m.displayName, el("span", { class: "pill" + (m.role === "owner" ? " green" : "") }, m.role)), el("div", { class: "sub" }, "@" + m.username)),
          (space.role === "owner" || self) ? el("button", { class: "btn danger sm", onclick: act(async () => {
            const okk = await confirmAsk(self ? "Leave this space?" : "Remove @" + m.username + "?", self ? "You will lose access immediately." : "They lose access immediately. Copies they already made cannot be recalled.", self ? "Leave" : "Remove");
            if (!okk) return;
            await api("DELETE", "/spaces/" + space.id + "/members/" + m.userId);
            if (self) { close(); await boot(); } else { await reload(); toast("Removed"); }
          }, err) }, self ? "Leave" : "Remove") : null);
      }));
    };
    const who = el("input", { name: "username", placeholder: "username", autocapitalize: "none", autocomplete: "off", spellcheck: "false", required: true });
    const role = el("select", { name: "role" }, el("option", { value: "editor" }, "Editor: can use everything in this space"), el("option", { value: "owner" }, "Owner: can also manage access"));
    const add = el("form", { onsubmit: act(async () => {
      const okk = await confirmAsk("Share \"" + space.name + "\" with @" + who.value + "?", "They will be able to see and run commands against EVERYTHING in this space: all its projects, conversations, files and any credentials saved in it. Your private space stays private.", "Share", false);
      if (!okk) return;
      await api("POST", "/spaces/" + space.id + "/members", { username: who.value, role: role.value }); who.value = ""; await reload(); toast("Shared");
    }, err) }, el("label", {}, "Add someone"), who, el("label", {}, "Their role"), role, err, el("div", { class: "foot" }, el("button", { type: "submit", class: "btn primary" }, "Share")));
    dlg.append(el("div", { class: "dlg" }, el("h3", {}, "Access: " + space.name), el("p", {}, "Everyone here can see and run everything in this space."), el("div", { class: "section" }, list),
      space.role === "owner" ? add : null, el("div", { class: "foot" }, el("button", { class: "btn", onclick: close }, "Done"))));
    dlg.addEventListener("cancel", (ev) => { ev.preventDefault(); close(); });
    document.body.append(dlg); dlg.showModal(); reload().catch((e) => { err.textContent = e.message; });
  }

  function spaceRow(s) {
    const err = el("p", { class: "err", role: "alert" });
    const priv = s.kind === "personal";
    return el("div", { class: "item" }, el("span", { class: "avatar" }, initial(s.name)),
      el("div", { class: "grow" },
        el("div", { class: "title" }, s.name, el("span", { class: "pill" + (priv ? "" : " green") }, priv ? "Private" : "Shared"), priv ? null : el("span", { class: "pill" }, s.role)),
        el("div", { class: "sub" }, priv ? "Only you can open this." : s.role === "owner" ? "You manage who has access." : "Owned by @" + s.owner), err),
      el("div", { class: "acts" },
        priv ? null : el("button", { class: "btn", onclick: () => membersDialog(s) }, "Manage access"),
        !priv && s.role === "owner" ? el("button", { class: "btn danger", onclick: act(async () => {
          if (!(await confirmAsk("Archive \"" + s.name + "\"?", "Nobody will be able to open it. The data is kept on disk.", "Archive"))) return;
          await api("POST", "/spaces/" + s.id + "/archive", {}); await boot(); toast("Archived");
        }, err) }, "Archive") : null,
        el("button", { class: "btn primary", disabled: !s.ready, onclick: act(async () => { const switching = !s.active; await api("POST", "/spaces/open", { spaceId: s.id }); if (switching) await wipeAppStorage(); location.assign("/"); }, err) }, s.ready ? "Open" : "Preparing…")));
  }

  // ---------- team mode: one shared Paseo, projects shared person by person ----------
  function shareDialog(team, project) {
    const dlg = el("dialog"); const err = el("p", { class: "err", role: "alert" });
    const close = () => { if (dlg.open) dlg.close(); dlg.remove(); };
    const boxes = team.people.map((u) => ({ u, box: el("input", { type: "checkbox", value: String(u.id), checked: project.members.includes(u.id) }) }));
    const form = el("form", { onsubmit: act(async () => {
      await api("POST", "/team/share", { root: project.root, userIds: boxes.filter((b) => b.box.checked).map((b) => b.u.id) });
      close(); toast("Saved"); await render();
    }, err) },
      el("h2", {}, "Who can see " + project.name + "?"),
      el("div", { class: "checks" }, boxes.map(({ u, box }) => el("label", { class: "check" }, box, el("span", {}, u.displayName, el("span", { class: "muted small" }, " @" + u.username))))),
      err, el("div", { class: "actions" }, el("button", { class: "btn ghost", type: "button", onclick: close }, "Cancel"), el("button", { class: "btn primary", type: "submit" }, "Save")));
    dlg.append(form); document.body.append(dlg); dlg.showModal();
  }
  async function teamProjectsPage() {
    const t = await api("GET", "/team");
    const names = (ids) => ids.map((id) => (id === t.me ? "you" : (t.people.find((p) => p.id === id) || {}).displayName || "someone")).join(", ");
    return [head("Projects", "One Paseo for everyone. You only see the projects shared with you.", el("a", { class: "btn primary", href: "/" }, "Open Paseo")),
      el("div", { class: "card" }, t.projects.length ? t.projects.map((p) => el("div", { class: "item" }, el("div", { class: "grow" }, el("div", { class: "title" }, p.name), el("div", { class: "sub" }, "Seen by " + names(p.members))),
        el("button", { class: "btn sm", onclick: () => shareDialog(t, p) }, "Share"))) : el("div", { class: "empty" }, "Open Paseo once and your projects appear here."))];
  }

  function projectsPage() {
    const mine = me.spaces.filter((s) => s.kind === "personal");
    const shared = me.spaces.filter((s) => s.kind === "shared");
    const newBtn = el("button", { class: "btn", onclick: () => ask({
      title: "New shared space",
      body: "A separate environment you can invite others into. Everyone in it can see and run everything in it, so keep personal credentials in your private space.",
      ok: "Create",
      fields: [{ name: "name", label: "Name", placeholder: "e.g. Sam & Jay", maxlength: 60 }],
      run: async (v) => { await api("POST", "/spaces", { name: v.name }); },
    }).then((v) => { if (v) { toast("Space created"); return boot(); } }) }, "New shared space");
    if (me.spaces.some((s) => !s.ready)) pollTimer = setTimeout(() => refreshMe(), 3000);
    return [head("Projects", "Open a space to work in Paseo.", newBtn),
      el("div", { class: "section" }, el("h2", {}, "My projects"), el("div", { class: "card" }, mine.map(spaceRow))),
      el("div", { class: "section" }, el("h2", {}, "Shared spaces"),
        shared.length ? el("div", { class: "card" }, shared.map(spaceRow)) : el("div", { class: "card empty" }, "Nothing shared yet. Create a shared space to work with a friend."))];
  }

  // ---------- apps & devices ----------
  async function devicesPage() {
    const { tokens } = await api("GET", "/app-tokens");
    const err = el("p", { class: "err", role: "alert" });
    const slot = el("div");
    const secure = location.protocol === "https:";
    const port = location.port || (secure ? "443" : "80");
    const sel = el("select", { name: "space" }, ...me.spaces.map((s) => el("option", { value: s.id }, s.name + (s.kind === "shared" ? " (shared)" : " (private)"))));
    const label = el("input", { name: "label", placeholder: "Name, e.g. Sam's iPhone", maxlength: 60, required: true });
    const list = el("div", { class: "card" });
    const renderList = (ts) => list.replaceChildren(...(ts.length ? ts.map((t) => el("div", { class: "item" },
      el("div", { class: "grow" }, el("div", { class: "title" }, t.label), el("div", { class: "sub" }, (me.team ? "" : t.spaceName + " · ") + (t.lastUsedAt ? "last used " + ago(t.lastUsedAt) : "never used"))),
      el("button", { class: "btn danger sm", onclick: act(async () => {
        if (!(await confirmAsk("Revoke \"" + t.label + "\"?", "That device is signed out immediately.", "Revoke"))) return;
        await api("DELETE", "/app-tokens/" + t.id); await refresh(); toast("Revoked");
      }, err) }, "Revoke"))) : [el("div", { class: "empty" }, "No devices connected yet.")]));
    const refresh = async () => { renderList((await api("GET", "/app-tokens")).tokens); slot.replaceChildren(); };
    renderList(tokens);
    const form = el("form", { onsubmit: act(async () => {
      const r = await api("POST", "/app-tokens", { spaceId: Number(me.team ? me.spaces.find((x) => x.kind === "personal").id : sel.value), label: label.value }); label.value = "";
      const field = el("input", { readonly: true, value: r.token, "aria-label": "App password" });
      slot.replaceChildren(el("div", { class: "callout" }, el("strong", {}, "Your new app password"), el("p", { class: "muted small" }, "Copy it now. It will not be shown again."),
        el("div", { class: "copyrow" }, field, el("button", { type: "button", class: "btn", onclick: () => { field.select(); copy(r.token, "App password"); } }, "Copy"))));
      renderList((await api("GET", "/app-tokens")).tokens);
    }, err) }, ...(me.team ? [] : [el("label", {}, "Space it can open"), sel]), el("label", {}, "Device name"), label, err, el("button", { class: "btn primary", type: "submit" }, "Create app password"));
    return [head("Apps & devices", "Use the Paseo mobile and desktop apps, or app.paseo.sh, with your account."),
      el("div", { class: "card pad" }, el("strong", {}, "Add this server to a Paseo app"),
        el("ol", { class: "steps" }, el("li", {}, "In the Paseo app choose ", el("b", {}, "Add host → Direct connection"), "."),
          el("li", {}, "Enter the details below."), el("li", {}, "Paste an app password (create one here) as the ", el("b", {}, "password"), ".")),
        el("dl", { class: "kv" }, el("dt", {}, "Host"), el("dd", {}, location.hostname), el("dt", {}, "Port"), el("dd", {}, port), el("dt", {}, "TLS / secure"), el("dd", {}, secure ? "On" : "Off"))),
      el("div", { class: "section" }, el("h2", {}, "New app password"), el("div", { class: "card pad" }, slot, form)),
      el("div", { class: "section" }, el("h2", {}, "Connected devices"), list)];
  }

  // ---------- GitHub ----------
  async function githubPage() {
    const err = el("p", { class: "err", role: "alert" }); const body = el("div");
    let poll = null;
    const render = async () => {
      clearTimeout(poll);
      let st;
      try { st = await api("GET", "/github"); } catch (e) { body.replaceChildren(el("div", { class: "card pad" }, el("p", { class: "muted" }, e.message))); return; }
      const nm = el("input", { name: "name", placeholder: "Your name", autocomplete: "off" });
      const em = el("input", { name: "email", placeholder: "you@example.com", type: "email", autocomplete: "off" });
      let status;
      if (st.connected) status = el("div", { class: "item" }, el("span", { class: "avatar" }, initial(st.login)), el("div", { class: "grow" }, el("div", { class: "title" }, "@" + st.login, el("span", { class: "pill green" }, "Connected")), el("div", { class: "sub" }, "Used only inside your private space.")),
        el("button", { class: "btn danger", onclick: act(async () => { if (!(await confirmAsk("Disconnect GitHub?", "Your private space will no longer be able to push or pull.", "Disconnect"))) return; await api("POST", "/github/logout", {}); await render(); toast("Disconnected"); }, err) }, "Disconnect"));
      else if (st.pending) {
        status = el("div", { class: "pad" }, el("p", { class: "muted" }, "Open ", el("a", { href: st.pending.url, target: "_blank", rel: "noopener noreferrer" }, st.pending.url.replace(/^https?:\/\//, "")), " and enter this code:"),
          el("div", { class: "code" }, st.pending.code), el("p", { class: "muted small" }, "Waiting for you to finish on GitHub…"),
          el("div", { class: "foot-row" }, el("button", { class: "btn", onclick: act(async () => { await api("POST", "/github/cancel", {}); await render(); }, err) }, "Cancel")));
        poll = setTimeout(render, 4000);
      } else status = el("div", { class: "item" }, el("div", { class: "grow" }, el("div", { class: "title" }, "Not connected"), el("div", { class: "sub" }, "Connecting links only YOUR account. Nobody else's sign-in changes.")),
        el("button", { class: "btn primary", onclick: act(async () => { await api("POST", "/github/login", {}); await render(); }, err) }, "Connect GitHub"));
      body.replaceChildren(el("div", { class: "card" }, status),
        el("div", { class: "section" }, el("h2", {}, "Commit author"), el("form", { class: "card pad", onsubmit: act(async () => { await api("POST", "/github/identity", { name: nm.value, email: em.value }); toast("Saved"); }, err) },
          el("p", { class: "muted small" }, "Used for commits you make. Separate from your GitHub sign-in."), el("label", {}, "Name"), nm, el("label", {}, "Email"), em, err, el("button", { class: "btn", type: "submit" }, "Save author"))));
    };
    await render();
    return [head("GitHub", "Connect your own GitHub account to your private space."), body];
  }

  // ---------- account ----------
  async function accountPage() {
    const err = el("p", { class: "err", role: "alert" }); const err2 = el("p", { class: "err", role: "alert" });
    const { sessions } = await api("GET", "/sessions");
    const c = el("input", { name: "current", type: "password", autocomplete: "current-password", required: true });
    const n = el("input", { name: "next", type: "password", autocomplete: "new-password", required: true, minlength: 12 });
    const sessList = el("div", { class: "card" }, sessions.map((s) => el("div", { class: "item" },
      el("div", { class: "grow" }, el("div", { class: "title" }, deviceName(s.userAgent), s.current ? el("span", { class: "pill green" }, "This device") : null), el("div", { class: "sub" }, "Last active " + ago(s.lastSeenAt))))));
    const logins = me.sharedLogins || [];
    return [head("Account", "@" + me.user.username + (me.user.role === "admin" ? " · administrator" : "")),
      el("div", { class: "section" }, el("h2", {}, "Logins from your team"), el("div", { class: "card" }, logins.length ? logins.map((l) => el("div", { class: "item" }, el("div", { class: "grow" }, el("div", { class: "title" }, l.name, el("span", { class: "pill green" }, "Active")), el("div", { class: "sub" }, (KIND_LABEL[l.kind] || l.kind) + ": available in your private space. You do not need to log in.")))) : [el("div", { class: "empty" }, "None. Run claude inside Paseo to log in yourself, or ask an administrator to share one.")])),
      el("div", { class: "section" }, el("h2", {}, "Password"), el("form", { class: "card pad", onsubmit: act(async () => {
        const r = await api("POST", "/password", { current: c.value, next: n.value }); c.value = n.value = "";
        toast("Password changed" + (r.revokedOtherSessions ? ". Signed out of " + r.revokedOtherSessions + " other device(s)" : ""));
      }, err) }, el("label", {}, "Current password"), c, el("label", {}, "New password"), n, el("p", { class: "field-hint" }, "12 or more characters. A passphrase is fine."), err, el("button", { class: "btn primary", type: "submit" }, "Change password"))),
      el("div", { class: "section" }, el("h2", {}, "Signed-in devices"), sessList,
        el("div", { class: "section" }, err2, el("button", { class: "btn", onclick: act(async () => {
          if (!(await confirmAsk("Sign out other devices?", "Every other browser signed in to your account will be signed out.", "Sign out others"))) return;
          const r = await api("POST", "/sessions/revoke-others", {}); toast("Signed out of " + r.revoked + " other session(s)"); await boot();
        }, err2) }, "Sign out other devices"))),
      el("div", { class: "section" }, el("button", { class: "btn", onclick: act(signOut) }, "Sign out"))];
  }
  function deviceName(ua) {
    ua = ua || "";
    const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Unknown device";
    const br = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
    return br + " on " + os;
  }

  // ---------- admin ----------
  const ACTION_LABELS = {
    "login.ok": "signed in", "login.failed": "failed sign-in", "login.rate_limited": "was rate-limited", logout: "signed out", "password.changed": "changed their password",
    "user.created": "created account", "user.promoted": "made administrator", "user.demoted": "made member", "user.disable": "disabled account", "user.enable": "enabled account",
    "user.reset-password": "reset password for", "user.revoke-sessions": "signed out everywhere", "space.created": "created space", "space.archived": "archived space",
    "space.member_added": "shared a space with", "space.member_removed": "removed from a space", "apptoken.created": "created an app password", "apptoken.revoked": "revoked an app password",
    "credential.created": "added shared login", "credential.updated": "changed shared login", "credential.deleted": "removed shared login", "github.login.start": "started GitHub sign-in", "github.logout": "disconnected GitHub", "github.identity": "set commit author", "sessions.revoke_others": "signed out other devices",
  };
  function randomPassphrase() {
    const a = new Uint8Array(12); crypto.getRandomValues(a);
    const abc = "abcdefghjkmnpqrstuvwxyz23456789";
    const s = Array.from(a, (b) => abc[b % abc.length]).join("");
    return s.slice(0, 4) + "-" + s.slice(4, 8) + "-" + s.slice(8, 12) + "-" + (Math.floor(Math.random() * 9000) + 1000);
  }
  async function adminUsers(content) {
    const { users } = await api("GET", "/admin/users");
    const addBtn = el("button", { class: "btn primary", onclick: () => addUserDialog() }, "Add user");
    const admins = users.filter((u) => u.role === "admin" && !u.disabled).length;
    const rows = users.map((u) => {
      const self = u.id === me.user.id; const err = el("p", { class: "err", role: "alert" });
      const btns = [];
      btns.push(el("button", { class: "btn sm", onclick: act(async () => {
        const to = u.role === "admin" ? "member" : "admin";
        if (!(await confirmAsk(to === "admin" ? "Make @" + u.username + " an administrator?" : "Make @" + u.username + " a regular member?", to === "admin" ? "Administrators can add and disable accounts, reset passwords and see account activity. They still cannot open anyone's projects." : "They lose the ability to manage accounts immediately.", to === "admin" ? "Make administrator" : "Make member", to !== "admin"))) return;
        await api("POST", "/admin/users/" + u.id + "/role", { role: to }); toast("Updated"); await boot();
      }, err) }, u.role === "admin" ? "Make member" : "Make admin"));
      btns.push(el("button", { class: "btn sm", onclick: () => ask({
        title: "Reset password for @" + u.username, body: "They are signed out everywhere and must choose a new password at next sign-in.", ok: "Reset password",
        fields: [{ name: "password", label: "Temporary password", value: randomPassphrase(), minlength: 12, hint: "12+ characters. You will need to pass it to them yourself." }],
        run: (v) => api("POST", "/admin/users/" + u.id + "/reset-password", { password: v.password }),
      }).then((v) => { if (v) { handover = { title: "Password reset", username: u.username, password: v.password }; toast("Password reset"); return render(); } }) }, "Reset password"));
      if (u.openSessions) btns.push(el("button", { class: "btn sm", onclick: act(async () => {
        if (!(await confirmAsk("Sign @" + u.username + " out everywhere?", "All their browsers and app passwords stop working immediately.", "Sign out"))) return;
        await api("POST", "/admin/users/" + u.id + "/revoke-sessions", {}); toast("Signed out"); await boot();
      }, err) }, "Sign out everywhere"));
      if (!self) btns.push(el("button", { class: "btn sm" + (u.disabled ? "" : " danger"), onclick: act(async () => {
        if (!u.disabled && !(await confirmAsk("Disable @" + u.username + "?", "They are signed out immediately and cannot sign in. Their data is kept.", "Disable"))) return;
        await api("POST", "/admin/users/" + u.id + (u.disabled ? "/enable" : "/disable"), {}); toast(u.disabled ? "Enabled" : "Disabled"); await boot();
      }, err) }, u.disabled ? "Enable" : "Disable"));
      return el("div", { class: "item" }, el("span", { class: "avatar" }, initial(u.displayName)),
        el("div", { class: "grow" },
          el("div", { class: "title" }, u.displayName, self ? el("span", { class: "pill" }, "You") : null, el("span", { class: "pill" + (u.role === "admin" ? " green" : "") }, u.role === "admin" ? "Administrator" : "Member"),
            u.disabled ? el("span", { class: "pill red" }, "Disabled") : null, u.mustChangePassword ? el("span", { class: "pill amber" }, "Temporary password") : null),
          el("div", { class: "sub" }, "@" + u.username + " · " + (u.openSessions ? "signed in" : u.lastSeenAt ? "last seen " + ago(u.lastSeenAt) : "never signed in")), err),
        el("div", { class: "acts" }, btns));
    });
    content.push(head("Admin", admins + " active administrator" + (admins === 1 ? "" : "s") + " · " + users.length + " account" + (users.length === 1 ? "" : "s"), addBtn), handoverCard(), el("div", { class: "card" }, rows),
      el("p", { class: "field-hint" }, "Administrators manage accounts only. Nobody, including administrators, can open another person's private projects."));
  }
  function handoverCard() {
    if (!handover) return null;
    const h = handover;
    const f = el("input", { readonly: true, value: h.password, "aria-label": "Temporary password" });
    return el("div", { class: "callout" }, el("strong", {}, h.title + " for @" + h.username),
      el("p", { class: "muted small" }, "Give them this temporary password. They choose their own when they first sign in. It will not be shown again once you leave this page."),
      el("div", { class: "copyrow" }, f, el("button", { class: "btn", onclick: () => { f.select(); copy(h.password, "Password"); } }, "Copy"), el("button", { class: "btn ghost", onclick: () => { handover = null; render(); } }, "Dismiss")));
  }
  function addUserDialog() {
    ask({
      title: "Add a user", body: "They get their own private space, GitHub and projects.", ok: "Create user",
      fields: [
        { name: "username", label: "Username", placeholder: "e.g. jay", hint: "3-24 characters: lowercase letters, digits, - or _." },
        { name: "displayName", label: "Display name (optional)", required: false, placeholder: "Jay" },
        { name: "password", label: "Temporary password", value: randomPassphrase(), minlength: 12 },
        { name: "role", label: "Role", type: "select", options: [["member", "Member"], ["admin", "Administrator"]] },
      ],
      run: (v) => api("POST", "/admin/users", { username: v.username.trim().toLowerCase(), displayName: v.displayName.trim() || undefined, password: v.password, role: v.role }),
    }).then((v) => { if (v) { handover = { title: "Account created", username: v.username.trim().toLowerCase(), password: v.password }; toast("User created"); return render(); } });
  }

  // ---------- admin: shared logins ----------
  const KIND_LABEL = { claude_token: "Claude subscription", anthropic_api_key: "Anthropic API key", openai_api_key: "OpenAI API key (Codex)" };
  function loginDialog(existing, users, done) {
    const dlg = el("dialog"); const err = el("p", { class: "err", role: "alert" });
    const close = () => { if (dlg.open) dlg.close(); dlg.remove(); };
    const name = el("input", { name: "name", placeholder: "e.g. Team Claude", maxlength: 40, required: true, value: existing ? existing.name : "", autocomplete: "off" });
    const kind = el("select", { name: "kind", disabled: !!existing }, el("option", { value: "claude_token" }, "Claude subscription token"), el("option", { value: "anthropic_api_key" }, "Anthropic API key"), el("option", { value: "openai_api_key" }, "OpenAI API key (for Codex)"));
    if (existing) kind.value = existing.kind;
    const secret = el("input", { name: "secret", type: "password", autocomplete: "off", autocapitalize: "none", spellcheck: "false", required: !existing, placeholder: existing ? "Leave empty to keep the current one" : "sk-…" });
    const hint = el("p", { class: "field-hint" });
    const setHint = () => { hint.textContent = kind.value === "claude_token" ? "On any computer signed in to Claude Code with your subscription, run: claude setup-token. Paste the token it prints." : kind.value === "openai_api_key" ? "An OpenAI API key (platform.openai.com/api-keys), used by Codex in everyone's environment. Usage is billed to that account; a ChatGPT subscription login cannot be shared this way." : "From the Anthropic Console. Usage is billed to that account."; };
    kind.addEventListener("change", setHint); setHint();
    const everyone = el("input", { type: "radio", name: "who", value: "everyone", checked: existing ? existing.everyone : true });
    const chosen = el("input", { type: "radio", name: "who", value: "chosen", checked: existing ? !existing.everyone : false });
    const boxes = users.filter((u) => !u.disabled).map((u) => ({ u, box: el("input", { type: "checkbox", value: String(u.id), checked: !!existing && existing.userIds.includes(u.id) }) }));
    const list = el("div", { class: "checks" }, boxes.map(({ u, box }) => el("label", { class: "check" }, box, el("span", {}, u.displayName, el("span", { class: "muted small" }, " @" + u.username)))));
    const sync = () => list.classList.toggle("hidden", !chosen.checked);
    everyone.addEventListener("change", sync); chosen.addEventListener("change", sync); sync();
    const form = el("form", { onsubmit: act(async () => {
      const body = { name: name.value, everyone: everyone.checked, userIds: boxes.filter((b) => b.box.checked).map((b) => b.u.id) };
      if (!existing) { body.kind = kind.value; body.secret = secret.value; } else if (secret.value) body.secret = secret.value;
      await api(existing ? "PUT" : "POST", "/admin/credentials" + (existing ? "/" + existing.id : ""), body);
      secret.value = ""; close(); toast(existing ? "Saved" : "Login added"); done();
    }, err) },
      el("h3", {}, existing ? "Edit shared login" : "Add a shared login"),
      el("p", {}, "It is delivered to each person's private environment automatically. Nobody has to log in."),
      el("label", {}, "Name"), name,
      existing ? null : [el("label", {}, "Type"), kind],
      el("label", {}, existing ? "Replace token or key (optional)" : "Token or key"), secret, hint,
      el("label", {}, "Who can use it"),
      el("div", { class: "radios" }, el("label", { class: "check" }, everyone, el("span", {}, "Everyone, including people added later")), el("label", { class: "check" }, chosen, el("span", {}, "Only people I choose"))),
      list, err,
      el("div", { class: "foot" }, el("button", { type: "button", class: "btn", onclick: close }, "Cancel"), el("button", { type: "submit", class: "btn primary" }, existing ? "Save" : "Add login")));
    dlg.append(el("div", { class: "dlg" }, form));
    dlg.addEventListener("cancel", (ev) => { ev.preventDefault(); close(); });
    document.body.append(dlg); dlg.showModal(); name.focus();
  }
  async function adminLogins(content) {
    const [{ credentials }, { users }] = await Promise.all([api("GET", "/admin/credentials"), api("GET", "/admin/users")]);
    const byId = new Map(users.map((u) => [u.id, u]));
    const rows = credentials.map((c) => {
      const err = el("p", { class: "err", role: "alert" });
      const d = c.delivery; const total = d.ok + d.pending + d.failed;
      const who = c.everyone ? "Everyone" : c.userIds.length ? c.userIds.map((id) => (byId.get(id) ? "@" + byId.get(id).username : "")).filter(Boolean).join(", ") : "Nobody yet";
      return el("div", { class: "item" },
        el("div", { class: "grow" },
          el("div", { class: "title" }, c.name, el("span", { class: "pill" }, KIND_LABEL[c.kind] || c.kind), el("span", { class: "pill " + (c.everyone ? "green" : "") }, c.everyone ? "Everyone" : c.userIds.length + (c.userIds.length === 1 ? " person" : " people")),
            d.failed ? el("span", { class: "pill red" }, "Problem in " + d.failed) : total && d.ok === total ? el("span", { class: "pill green" }, "Active in " + d.ok) : total ? el("span", { class: "pill amber" }, "Waiting: " + (d.pending) + " of " + total) : null),
          el("div", { class: "sub" }, who + " · ", el("span", { class: "mono" }, c.hint)), err),
        el("div", { class: "acts" },
          el("button", { class: "btn sm", onclick: () => loginDialog(c, users, () => render()) }, "Edit"),
          el("button", { class: "btn sm danger", onclick: act(async () => {
            if (!(await confirmAsk("Remove \"" + c.name + "\"?", "It is taken away from everyone straight away: their next Claude session will not have it. If anyone should no longer be able to use this token, also revoke it in your Claude account, because people who had it could have copied it.", "Remove"))) return;
            await api("DELETE", "/admin/credentials/" + c.id); toast("Removed"); await render();
          }, err) }, "Remove")));
    });
    const add = el("button", { class: "btn primary", onclick: () => loginDialog(null, users, () => render()) }, "Add login");
    content.push(head("Admin", "Share a Claude login so nobody has to sign in to Claude themselves.", add),
      credentials.length ? el("div", { class: "card" }, rows) : el("div", { class: "card pad" },
        el("strong", {}, "No shared logins yet"),
        el("ol", { class: "steps" }, el("li", {}, "On any computer where Claude Code is signed in with your subscription, run ", el("b", {}, "claude setup-token"), "."), el("li", {}, "Copy the token it prints (it starts with ", el("b", {}, "sk-ant-"), ")."), el("li", {}, "Choose ", el("b", {}, "Add login"), ", paste it, and pick who can use it."))),
      el("p", { class: "field-hint" }, "People you give a login to can use it from inside their own environment, so treat it like sharing the password. To cut someone off, remove their access and replace the token. A shared space uses its creator's logins."));
  }

  async function adminActivity(content) {
    const { events } = await api("GET", "/admin/audit");
    content.push(head("Admin", "Recent account activity"), el("div", { class: "card log" }, events.length ? events.map((e) => el("div", { class: "item" },
      el("div", { class: "grow" }, el("b", {}, e.actor ? "@" + e.actor : "Someone"), " " + (ACTION_LABELS[e.action] || e.action), e.target ? el("span", { class: "muted" }, " " + e.target) : null, e.ip ? el("span", { class: "faint" }, " · " + e.ip) : null),
      el("time", { title: new Date(e.at).toLocaleString() }, ago(e.at)))) : [el("div", { class: "empty" }, "Nothing yet.")]));
  }
  async function adminPage(sub) {
    const content = [];
    const cur = (k) => (sub === k || (k === "people" && sub !== "activity" && sub !== "logins") ? { "aria-current": "page" } : {});
    const tabs = el("div", { class: "tabs" }, el("a", { href: "#/admin", ...cur("people") }, "People"), me.team ? null : el("a", { href: "#/admin/logins", ...cur("logins") }, "Shared logins"), el("a", { href: "#/admin/activity", ...cur("activity") }, "Activity"));
    if (sub === "activity") await adminActivity(content); else if (sub === "logins") await adminLogins(content); else await adminUsers(content);
    return [content[0], tabs, ...content.slice(1)];
  }

  // ---------- render loop ----------
  async function refreshMe() {
    try { me = await api("GET", "/me"); csrf = me.csrf; } catch (e) { if (e.status === 401) { await boot(); } return; }
    if (route().page === "projects") await render();
  }
  async function render() {
    clearTimeout(pollTimer);
    const my = ++renderToken;
    const r = route();
    const titles = { projects: "Projects", devices: "Apps & devices", github: "GitHub", account: "Account", admin: "Admin" };
    document.title = titles[r.page] + " · Paseo Together";
    let content;
    try {
      content = r.page === "devices" ? await devicesPage() : r.page === "github" ? await githubPage() : r.page === "account" ? await accountPage() : r.page === "admin" ? await adminPage(r.sub) : me.team ? await teamProjectsPage() : projectsPage();
    } catch (e) {
      if (e.status === 401) { await boot(); return; }
      content = [head(titles[r.page]), el("div", { class: "card empty" }, e.message)];
    }
    if (my !== renderToken) return; // a newer render started while this one was loading
    shell(r.page, content);
    const key = r.page + "/" + r.sub;
    if (key !== lastRoute) { lastRoute = key; window.scrollTo(0, 0); }
  }

  async function boot() {
    clearTimeout(pollTimer);
    try { me = await api("GET", "/me"); csrf = me.csrf; }
    catch (e) {
      me = null;
      if (e.status === 401) return loginView();
      root.replaceChildren(el("div", { class: "auth" }, el("div", { class: "auth-card" }, el("div", { class: "card pad" }, el("p", { class: "err" }, e.message)))));
      return;
    }
    if (me.mustChangePassword) return forcedPasswordView();
    await render();
  }
  window.addEventListener("hashchange", () => { handover = null; if (me && !me.mustChangePassword) render(); });
  boot();
})();
