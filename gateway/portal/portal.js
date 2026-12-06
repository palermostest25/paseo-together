"use strict";
(() => {
  const app = document.getElementById("app");
  let csrf = "";
  let me = null;

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  };
  const api = async (method, path, body) => {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET") headers["x-pt-csrf"] = csrf;
    const r = await fetch("/_pt/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
    let data = {};
    try { data = await r.json(); } catch { /* empty */ }
    if (!r.ok) { const e = new Error(data.error || "Request failed (" + r.status + ")"); e.status = r.status; e.isLogin = path === "/login"; throw e; }
    return data;
  };
  const errBox = () => el("p", { class: "err", role: "alert" });
  const run = (box, fn) => async (ev) => {
    ev && ev.preventDefault && ev.preventDefault();
    box.textContent = "";
    try { await fn(); } catch (e) { box.textContent = e.message; if (e.status === 401 && !e.isLogin) await boot(); /* session expired: back to login */ }
  };

  function loginView() {
    const err = errBox();
    const u = el("input", { id: "u", name: "username", autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true });
    const p = el("input", { id: "p", name: "password", type: "password", autocomplete: "current-password", required: true });
    const f = el("form", { onsubmit: run(err, async () => {
      const r = await api("POST", "/login", { username: u.value, password: p.value });
      p.value = ""; csrf = r.csrf; if (!location.pathname.startsWith("/_pt")) { location.reload(); return; } await boot();
    }) },
      el("label", { for: "u" }, "Username"), u,
      el("label", { for: "p" }, "Password"), p,
      err, el("button", { class: "primary", type: "submit", style: "width:100%" }, "Sign in"));
    app.replaceChildren(el("div", { class: "login" }, el("h1", {}, "Paseo Together"), el("p", { class: "muted" }, "Sign in to your projects."), f));
  }

  function changePasswordView(forced) {
    const err = errBox(); const ok = el("p", { class: "ok" });
    const c = el("input", { type: "password", autocomplete: "current-password", required: true });
    const n = el("input", { type: "password", autocomplete: "new-password", required: true, minlength: 12 });
    return el("form", { class: forced ? "login" : "card", onsubmit: run(err, async () => {
      const r = await api("POST", "/password", { current: c.value, next: n.value });
      c.value = n.value = ""; ok.textContent = "Password changed. Other sessions signed out (" + r.revokedOtherSessions + ").";
      if (forced) await boot();
    }) },
      forced ? el("h1", {}, "Choose a new password") : el("strong", {}, "Change password"),
      forced ? el("p", { class: "muted" }, "Your administrator set a temporary password. Pick your own (12+ characters; a passphrase is fine).") : null,
      el("label", {}, "Current password"), c, el("label", {}, "New password"), n, err, ok,
      el("button", { class: "primary", type: "submit" }, "Change password"));
  }

  async function membersDialog(space) {
    const dlg = el("dialog");
    const list = el("div"); const err = errBox();
    const reload = async () => {
      const { members } = await api("GET", "/spaces/" + space.id + "/members");
      list.replaceChildren(...members.map((m) => el("div", { class: "row card" },
        el("span", {}, m.displayName, " ", el("span", { class: "muted small" }, "@" + m.username), " ", el("span", { class: "badge" }, m.role)),
        (space.role === "owner" || m.userId === me.user.id) ? el("button", { class: "danger", onclick: run(err, async () => {
          if (!confirm(m.userId === me.user.id ? "Leave this space?" : "Remove " + m.username + "? They lose access immediately. Copies they already made cannot be recalled.")) return;
          await api("DELETE", "/spaces/" + space.id + "/members/" + m.userId);
          if (m.userId === me.user.id) { dlg.close(); await boot(); } else await reload();
        }) }, m.userId === me.user.id ? "Leave" : "Remove") : null)));
    };
    const who = el("input", { placeholder: "username", autocapitalize: "none", autocomplete: "off" });
    const role = el("select", {}, el("option", { value: "editor" }, "Editor – can use everything in this space"), el("option", { value: "owner" }, "Owner – can also manage access"));
    const add = el("form", { onsubmit: run(err, async () => {
      if (!confirm("Share \"" + space.name + "\" with " + who.value + "?\n\nThey will be able to see and run commands against EVERYTHING in this space (all its projects, conversations, files and any credentials saved in it). Your personal space stays private.")) return;
      await api("POST", "/spaces/" + space.id + "/members", { username: who.value, role: role.value }); who.value = ""; await reload();
    }) }, el("label", {}, "Invite a user"), who, el("label", {}, "Role"), role, el("button", { class: "primary", type: "submit", style: "margin-top:8px" }, "Share"));
    dlg.append(el("h1", {}, "Access: ", space.name), list, space.role === "owner" ? add : null, err, el("div", { class: "actions", style: "margin-top:12px" }, el("button", { onclick: () => { dlg.close(); dlg.remove(); } }, "Close")));
    document.body.append(dlg); dlg.showModal(); await reload();
  }

  function spaceCard(s) {
    const err = errBox();
    const open = el("button", { class: "primary", disabled: !s.ready, onclick: run(err, async () => { await api("POST", "/spaces/open", { spaceId: s.id }); location.assign("/"); }) }, s.ready ? "Open" : "Preparing…");
    return el("div", { class: "card" },
      el("div", { class: "row" }, el("strong", {}, s.name), el("span", {}, el("span", { class: "badge" + (s.kind === "shared" ? " on" : "") }, s.kind === "shared" ? "Shared" : "Private"), " ", el("span", { class: "badge" }, s.role))),
      el("div", { class: "muted small" }, s.kind === "personal" ? "Only you can access this space." : "Owner: @" + s.owner),
      el("div", { class: "actions", style: "margin-top:8px" }, open,
        s.kind === "shared" ? el("button", { onclick: () => membersDialog(s) }, "Manage access") : null,
        s.kind === "shared" && s.role === "owner" ? el("button", { class: "danger", onclick: run(err, async () => { if (confirm("Archive \"" + s.name + "\"? Nobody will be able to open it. Data is kept on disk.")) { await api("POST", "/spaces/" + s.id + "/archive", {}); await boot(); } }) }, "Archive") : null),
      err);
  }

  function newSpaceForm() {
    const err = errBox(); const name = el("input", { placeholder: "e.g. Sam & Jay", maxlength: 60, required: true });
    return el("form", { class: "card", onsubmit: run(err, async () => { await api("POST", "/spaces", { name: name.value }); name.value = ""; await boot(); }) },
      el("strong", {}, "New shared space"), el("p", { class: "muted small" }, "A shared space is a separate environment you can invite others into. Everyone in it can see and run everything in it, so keep personal credentials in your private space."),
      name, err, el("button", { type: "submit", style: "margin-top:8px" }, "Create"));
  }

  async function githubCard() {
    const err = errBox(); const box = el("div", { class: "card" });
    const render = async () => {
      let st;
      try { st = await api("GET", "/github"); } catch (e) { box.replaceChildren(el("strong", {}, "GitHub"), el("p", { class: "muted" }, e.message), err); return; }
      const kids = [el("strong", {}, "Your GitHub account")];
      if (st.connected) kids.push(el("p", {}, "Connected as ", el("strong", {}, "@" + st.login), ". Used only in your private space."), el("button", { class: "danger", onclick: run(err, async () => { await api("POST", "/github/logout", {}); await render(); }) }, "Disconnect"));
      else if (st.pending) kids.push(el("p", {}, "Open ", el("a", { href: st.pending.url, target: "_blank", rel: "noopener noreferrer" }, "github.com/login/device"), " and enter this code:"), el("p", {}, el("strong", { style: "font-size:1.6rem;letter-spacing:.1em" }, st.pending.code)), el("div", { class: "actions" }, el("button", { onclick: run(err, async () => { await render(); }) }, "I've entered it – refresh"), el("button", { onclick: run(err, async () => { await api("POST", "/github/cancel", {}); await render(); }) }, "Cancel")));
      else kids.push(el("p", { class: "muted" }, "Not connected. Connecting links only YOUR account; nobody else's login changes."), el("button", { class: "primary", onclick: run(err, async () => { await api("POST", "/github/login", {}); await render(); }) }, "Connect GitHub"));
      const nm = el("input", { placeholder: "Git author name" }); const em = el("input", { placeholder: "Git author email", type: "email" });
      kids.push(el("form", { onsubmit: run(err, async () => { await api("POST", "/github/identity", { name: nm.value, email: em.value }); alert("Saved."); }) }, el("label", {}, "Commit author (separate from sign-in)"), nm, em, el("button", { type: "submit", style: "margin-top:8px" }, "Save author")), err);
      box.replaceChildren(...kids);
    };
    await render();
    return box;
  }

  async function appsCard() {
    const err = errBox(); const box = el("div", { class: "card" });
    const render = async (fresh) => {
      const { tokens } = await api("GET", "/app-tokens");
      const sel = el("select", {}, ...me.spaces.map((s) => el("option", { value: s.id }, s.name + (s.kind === "shared" ? " (shared)" : " (private)"))));
      const label = el("input", { placeholder: "Name, e.g. Sam's iPhone", maxlength: 60, required: true });
      const kids = [el("strong", {}, "Apps & devices"),
        el("p", { class: "muted small" }, "Use the Paseo mobile/desktop app (or app.paseo.sh): add a host with this site's address, port 443 with TLS, and paste an app password as the host password. Each app password opens exactly one space, can be revoked any time, and is shown only once.")];
      if (fresh) {
        const box2 = el("input", { readonly: true, value: fresh.token, style: "font-family:monospace" });
        kids.push(el("div", { class: "card" }, el("strong", {}, "Your new app password (copy it now – it will not be shown again)"), box2,
          el("p", { class: "muted small" }, "Host: ", fresh.host, " · TLS on · port 443"),
          el("button", { onclick: () => { box2.select(); if (navigator.clipboard) navigator.clipboard.writeText(fresh.token); } }, "Copy")));
      }
      kids.push(el("form", { onsubmit: run(err, async () => { const r = await api("POST", "/app-tokens", { spaceId: Number(sel.value), label: label.value }); label.value = ""; await render(r); }) },
        el("label", {}, "Space"), sel, el("label", {}, "Device name"), label, el("button", { class: "primary", type: "submit", style: "margin-top:8px" }, "Create app password")));
      for (const t of tokens) kids.push(el("div", { class: "row card" }, el("span", {}, el("strong", {}, t.label), " ", el("span", { class: "muted small" }, "→ " + t.spaceName + (t.lastUsedAt ? " · last used " + new Date(t.lastUsedAt).toLocaleDateString() : " · never used"))),
        el("button", { class: "danger", onclick: run(err, async () => { if (confirm("Revoke \"" + t.label + "\"? That device is signed out immediately.")) { await api("DELETE", "/app-tokens/" + t.id); await render(); } }) }, "Revoke")));
      kids.push(err);
      box.replaceChildren(...kids);
    };
    await render();
    return box;
  }

  async function adminView() {
    const err = errBox(); const box = el("div");
    const { users } = await api("GET", "/admin/users");
    const un = el("input", { placeholder: "username", autocapitalize: "none", autocomplete: "off" });
    const pw = el("input", { type: "text", placeholder: "temporary password (12+ chars)", autocomplete: "off" });
    const roleSel = el("select", {}, el("option", { value: "member" }, "Member"), el("option", { value: "admin" }, "Administrator"));
    const create = el("form", { class: "card", onsubmit: run(err, async () => { await api("POST", "/admin/users", { username: un.value, password: pw.value, role: roleSel.value }); await boot(); }) },
      el("strong", {}, "Add a user"), un, pw, roleSel, err, el("button", { class: "primary", type: "submit", style: "margin-top:8px" }, "Create user"));
    box.append(create, ...users.map((u) => el("div", { class: "card row" },
      el("span", {}, "@" + u.username, " ", el("span", { class: "badge" }, u.role), u.disabled ? el("span", { class: "badge" }, "disabled") : null),
      el("span", { class: "actions" },
        el("button", { onclick: run(err, async () => { const t = prompt("New temporary password for " + u.username + " (12+ chars):"); if (t) { await api("POST", "/admin/users/" + u.id + "/reset-password", { password: t }); alert("Done. They must choose a new password at next sign-in."); } }) }, "Reset password"),
        el("button", { class: u.disabled ? "" : "danger", onclick: run(err, async () => { await api("POST", "/admin/users/" + u.id + (u.disabled ? "/enable" : "/disable"), {}); await boot(); }) }, u.disabled ? "Enable" : "Disable")))));
    return box;
  }

  async function mainView() {
    const err = errBox();
    const sections = [
      el("header", {}, el("h1", {}, "Paseo Together"), el("span", { class: "actions" }, el("span", { class: "muted" }, "@" + me.user.username), el("button", { onclick: run(err, async () => { await api("POST", "/logout", {}); csrf = ""; await boot(); }) }, "Sign out"))),
      err,
      el("h2", {}, "My projects"), ...me.spaces.filter((s) => s.kind === "personal").map(spaceCard),
      el("h2", {}, "Shared with me"), ...(me.spaces.filter((s) => s.kind === "shared").map(spaceCard)),
      newSpaceForm(),
      el("h2", {}, "Apps & devices"), await appsCard(),
      el("h2", {}, "GitHub"), await githubCard(),
      el("h2", {}, "Account"), changePasswordView(false),
      el("div", { class: "actions" }, el("button", { onclick: run(err, async () => { const r = await api("POST", "/sessions/revoke-others", {}); alert("Signed out of " + r.revoked + " other session(s)."); }) }, "Sign out other devices")),
    ];
    if (me.user.role === "admin") sections.push(el("h2", {}, "Administration"), await adminView());
    app.replaceChildren(...sections);
  }

  async function boot() {
    try {
      me = await api("GET", "/me");
      csrf = me.csrf;
    } catch (e) {
      if (e.status === 401) return loginView();
      app.replaceChildren(el("p", { class: "err" }, e.message)); return;
    }
    if (me.mustChangePassword) return app.replaceChildren(changePasswordView(true));
    await mainView();
  }
  boot();
})();
