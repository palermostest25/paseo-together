"use strict";
// Injected into the Paseo web UI for signed-in browser sessions: a small, unobtrusive link back to the portal
// (spaces, sharing, apps & devices, GitHub, account). Contains no data and no credentials.
(() => {
  if (window.__ptDock) return;
  window.__ptDock = true;
  const a = document.createElement("a");
  a.href = "/_pt/";
  a.textContent = "\u21C4";
  a.title = "Paseo Together: spaces, sharing, apps & account";
  a.setAttribute("aria-label", "Paseo Together: spaces, sharing, apps and account");
  Object.assign(a.style, {
    position: "fixed", right: "8px", bottom: "calc(8px + env(safe-area-inset-bottom, 0px))", zIndex: "2147483000",
    width: "30px", height: "30px", borderRadius: "15px", display: "flex", alignItems: "center", justifyContent: "center",
    background: "rgba(40,40,48,.55)", color: "#fff", font: "600 15px system-ui,sans-serif", textDecoration: "none", opacity: ".4", transition: "opacity .15s",
  });
  a.addEventListener("mouseenter", () => (a.style.opacity = "1"));
  a.addEventListener("mouseleave", () => (a.style.opacity = ".4"));
  (document.body || document.documentElement).appendChild(a);
})();
