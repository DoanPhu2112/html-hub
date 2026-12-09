// Served by penpot-gate (deploy/penpot/gate.conf) and injected into Penpot's index.html.
// Penpot 2.19 navigates in-app with history.pushState/replaceState and the `screen` query parameter, which
// never reaches nginx. When Penpot moves to a screen the hub does not allow (dashboard, settings, team...),
// send the top window to the hub. Keep ALLOWED in sync with $penpot_screen_ok in gate.conf.
(function () {
  var script = document.currentScript;
  var hub = script && script.getAttribute("data-hub");
  if (!hub) return;
  var hubOrigin;
  try { hubOrigin = new URL(hub).origin; } catch (e) { return; }
  var ALLOWED = {
    "workspace": 1,
    "auth-login": 1,
    "auth-register-validate": 1,
    "auth-register-success": 1,
    "auth-verify-token": 1,
    "frame-preview": 1,
    "render-sprite": 1
  };
  var leaving = false;
  function check() {
    var screen = new URLSearchParams(window.location.search).get("screen");
    // OIDC sign-in (Cloudflare Access / Google) cannot run inside the hub iframe (CSP + X-Frame-Options).
    // Tell the hub page so it offers a top-level "Sign in to Penpot" tab.
    if (screen === "auth-login" && window !== window.top) {
      try { window.parent.postMessage({ type: "penpot-gate:auth-login" }, hubOrigin); } catch (e) {}
      return;
    }
    if (leaving || (screen && ALLOWED[screen])) return;
    leaving = true;
    // Tell the hub page (if framed), then try to move the top window; fall back to this frame.
    try { window.parent.postMessage({ type: "penpot-gate:leave", screen: screen || "" }, hubOrigin); } catch (e) {}
    try { window.top.location.href = hub; } catch (e) { window.location.href = hub; }
  }
  ["pushState", "replaceState"].forEach(function (name) {
    var original = window.history[name];
    window.history[name] = function () {
      var result = original.apply(this, arguments);
      check();
      return result;
    };
  });
  window.addEventListener("popstate", check);
  check();
  // The hub's design page can hide Penpot's right sidebar (Design / Prototype / Inspect) for more canvas room:
  // postMessage({type:"hub-ui:right-panel", hidden:boolean}), accepted only from the hub origin. Penpot 2.19.5
  // renders it as <aside id="right-sidebar-aside">; its viewport (a ResizeObserver) grows by itself when hidden.
  // A missing element or a missing <head> is harmless: the style simply matches nothing.
  window.addEventListener("message", function (event) {
    try {
      if (event.origin !== hubOrigin || !event.data || event.data.type !== "hub-ui:right-panel") return;
      var style = document.getElementById("hub-right-panel-style");
      if (event.data.hidden === true) {
        if (!style) {
          style = document.createElement("style");
          style.id = "hub-right-panel-style";
          style.textContent = "#right-sidebar-aside{display:none !important}";
          (document.head || document.documentElement).appendChild(style);
        }
      } else if (style && style.parentNode) {
        style.parentNode.removeChild(style);
      }
      // Nudge anything that sizes itself from the window.
      try { window.dispatchEvent(new Event("resize")); } catch (e) {}
    } catch (e) {}
  });
})();
