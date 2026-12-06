"use strict";
// Injected into the Paseo web UI for signed-in browser sessions: a slim edge tab that links back to the portal
// (projects, sharing, apps & devices, GitHub, account). Contains no data and no credentials.
// Styled through the CSSOM, which the page's CSP allows.
(() => {
  if (window.__ptDock) return;
  window.__ptDock = true;
  const a = document.createElement("a");
  a.href = "/_pt/";
  a.textContent = "P";
  a.title = "Paseo Together: projects, sharing, apps & account";
  a.setAttribute("aria-label", "Paseo Together: projects, sharing, apps and account");
  Object.assign(a.style, {
    position: "fixed", right: "0", top: "38%", zIndex: "2147483000",
    width: "22px", height: "44px", borderRadius: "10px 0 0 10px", display: "flex", alignItems: "center", justifyContent: "center",
    background: "#20744A", color: "#fff", font: "700 13px ui-sans-serif,system-ui,-apple-system,sans-serif", textDecoration: "none",
    boxShadow: "0 2px 10px rgba(0,0,0,.35)", opacity: ".5", transition: "opacity .15s, width .15s", paddingRight: "env(safe-area-inset-right, 0px)",
  });
  const on = () => { a.style.opacity = "1"; a.style.width = "28px"; };
  const off = () => { a.style.opacity = ".5"; a.style.width = "22px"; };
  a.addEventListener("mouseenter", on); a.addEventListener("mouseleave", off); a.addEventListener("focus", on); a.addEventListener("blur", off);
  (document.body || document.documentElement).appendChild(a);
})();
