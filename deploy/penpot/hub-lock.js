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
})();
