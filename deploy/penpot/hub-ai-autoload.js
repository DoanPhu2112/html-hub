// Served by penpot-gate (deploy/penpot/gate.conf) next to hub-lock.js and injected into Penpot's index.html:
//   <script src="/hub-ai-autoload.js" data-hub="https://hub.example/" data-manifest="https://hub.example/penpot-plugin/manifest.json"></script>
// When the workspace of a file is ready it installs (once per Penpot profile) and opens the "HTML Hub AI" plugin
// for the signed-in user, hidden, so the hub's design page connects to the AI with no clicks.
//
// It relies on Penpot 2.19 internals: window["ɵloadPlugin"], window["ɵunloadPlugin"], window["ɵcontext"], the RPCs
// get-profile and add-profile-plugin, and the <plugin-modal> element. Each is feature-checked; when anything is
// missing or fails it does nothing visible and the hub page keeps its manual "Open Plugins -> HTML Hub AI" help.
// Run the end-to-end check (scripts/e2e-autoconnect.js) before every Penpot upgrade.
//
// Why one reload: Penpot checks plugin permissions against the plugin list it loaded with the profile at page start.
// A plugin opened before it is in that list can read and create shapes but its writes are silently dropped.
//
// It does nothing until the hub's design page asks (postMessage({type:"hub-ai:want"}), sent only when the AI is
// enabled for the user), so users without AI never get the plugin. The hub can ask for a re-open (its Reconnect
// button): postMessage({type:"hub-ai:open"}).
// State reported to the hub page: postMessage({type:"penpot-gate:ai-autoload", state, detail}), with state one of
// waiting | installing | loaded | unavailable | failed.
// Attributes: data-hub (required), data-manifest, data-hidden="0" (keep the panel visible), data-framed-only="0"
// (also run when Penpot is the top window), data-poll-ms and data-runtime-wait-ms (tests).
(function () {
  "use strict";
  var script = document.currentScript;
  var hub = script && script.getAttribute("data-hub");
  if (!hub || window.__hubAiAutoload) return;
  var hubOrigin, manifestUrl, pluginPrefix;
  try {
    hubOrigin = new URL(hub).origin;
    manifestUrl = new URL(script.getAttribute("data-manifest") || "penpot-plugin/manifest.json", hub).href;
    pluginPrefix = new URL(manifestUrl).origin + "/penpot-plugin/";
  } catch (e) { return; }
  if (script.getAttribute("data-framed-only") !== "0" && window.top === window) return;

  function numberAttr(name, fallback) {
    var value = Number(script.getAttribute(name));
    return value > 0 ? value : fallback;
  }
  var HIDE = script.getAttribute("data-hidden") !== "0";
  var POLL_MS = numberAttr("data-poll-ms", 700);
  var RUNTIME_WAIT_MS = numberAttr("data-runtime-wait-ms", 45000); // no runtime by then: this Penpot is not compatible
  var WORKSPACE_WAIT_MS = 90000;                                    // then how long the workspace may take to open the file
  var RELOAD_KEY = "hub-ai-autoload:reloaded";
  // The only permissions the plugin may get, whatever the manifest says (no Penpot consent dialog is shown).
  var ALLOWED_PERMISSIONS = { "content:read": 1, "content:write": 1, "library:read": 1, "library:write": 1 };

  var wanted = false;   // the hub page asked for the plugin
  var startedAt = Date.now();
  var loadedFor = null; // file id the plugin was opened for
  var busy = false;
  var gaveUp = false;
  var reloading = false;
  var failures = 0;
  var manifestPromise = null;
  window.__hubAiAutoload = { state: "waiting", detail: "" };

  function report(state, detail) {
    window.__hubAiAutoload = { state: state, detail: detail || "" };
    try { window.parent.postMessage({ type: "penpot-gate:ai-autoload", state: state, detail: detail || "" }, hubOrigin); } catch (e) {}
  }
  function giveUp(reason) { gaveUp = true; report("unavailable", reason); }

  // Deterministic id for the plugin entry, so every tab of the same user picks the same one.
  function stableUuid(text) {
    var out = "";
    for (var seed = 0; seed < 4; seed++) {
      var h = 2166136261 ^ (seed * 16777619);
      for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      out += ("00000000" + (h >>> 0).toString(16)).slice(-8);
    }
    return out.slice(0, 8) + "-" + out.slice(8, 12) + "-4" + out.slice(13, 16) + "-8" + out.slice(17, 20) + "-" + out.slice(20, 32);
  }

  function getManifest() {
    if (!manifestPromise) {
      manifestPromise = fetch(manifestUrl, { credentials: "omit" }).then(function (response) {
        if (!response.ok) throw new Error("manifest " + response.status);
        return response.json();
      }).then(function (m) {
        if (!m || typeof m.name !== "string" || typeof m.code !== "string" || !Array.isArray(m.permissions)) throw new Error("bad manifest");
        m.permissions.forEach(function (permission) {
          if (!ALLOWED_PERMISSIONS[permission]) throw new Error("the manifest asks for a permission this script does not grant: " + permission);
        });
        return {
          name: m.name,
          description: m.description || "",
          host: new URL(manifestUrl).origin,
          code: new URL(m.code, manifestUrl).href,
          permissions: m.permissions.slice()
        };
      });
      manifestPromise.catch(function () { manifestPromise = null; });
    }
    return manifestPromise;
  }

  // → { id, installed }: the profile's entry for our plugin, installing it when absent (at most once per tab).
  function ensureInstalled(m) {
    return fetch("/api/main/methods/get-profile", { credentials: "same-origin", headers: { accept: "application/json" } })
      .then(function (response) {
        if (!response.ok) throw new Error("get-profile " + response.status);
        return response.json();
      })
      .then(function (profile) {
        var data = (profile && profile.props && profile.props.plugins && profile.props.plugins.data) || {};
        var found = null;
        Object.keys(data).forEach(function (key) {
          var p = data[key];
          if (!found && p && p.pluginId && (p.url === manifestUrl || p.code === m.code)) found = p;
        });
        if (found) {
          var existingPerms = Array.isArray(found.permissions) ? found.permissions : null;
          var needsUpgrade = existingPerms && m.permissions.some(function (perm) { return existingPerms.indexOf(perm) === -1; });
          if (!needsUpgrade) return { id: found.pluginId, installed: false };
          var upgraded = null;
          try { upgraded = window.sessionStorage.getItem(RELOAD_KEY); } catch (e) {}
          if (upgraded) return { id: found.pluginId, installed: false };
          return fetch("/api/main/methods/add-profile-plugin", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ plugin: {
              pluginId: found.pluginId, name: m.name, description: m.description, host: m.host, code: m.code,
              permissions: m.permissions, version: 1, url: manifestUrl
            } })
          }).then(function (response) {
            if (!response.ok) return { id: found.pluginId, installed: false };
            return { id: found.pluginId, installed: true };
          });
        }
        var reloaded = null;
        try { reloaded = window.sessionStorage.getItem(RELOAD_KEY); } catch (e) {}
        if (reloaded) throw new Error("the plugin is still not installed after a reload");
        // The install must be followed by one reload, which needs sessionStorage: without it, do not install.
        try {
          window.sessionStorage.setItem(RELOAD_KEY + ":probe", "1");
          window.sessionStorage.removeItem(RELOAD_KEY + ":probe");
        } catch (e) {
          var unavailable = new Error("sessionStorage is not available");
          unavailable.unavailable = true;
          throw unavailable;
        }
        var id = stableUuid(manifestUrl);
        return fetch("/api/main/methods/add-profile-plugin", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ plugin: {
            pluginId: id, name: m.name, description: m.description, host: m.host, code: m.code,
            permissions: m.permissions, version: 1, url: manifestUrl
          } })
        }).then(function (response) {
          if (!response.ok) throw new Error("add-profile-plugin " + response.status);
          return { id: id, installed: true };
        });
      });
  }

  function panelOpen() {
    var modals = document.querySelectorAll("plugin-modal");
    for (var i = 0; i < modals.length; i++) {
      if ((modals[i].getAttribute("iframe-src") || "").indexOf(pluginPrefix) === 0) return true;
    }
    return false;
  }

  function hidePanel() {
    if (!HIDE || document.getElementById("hub-ai-autoload-style")) return;
    var style = document.createElement("style");
    style.id = "hub-ai-autoload-style";
    // Penpot clamps the panel to at least 200x200, so it is hidden instead; hidden, it keeps running.
    style.textContent = 'plugin-modal[iframe-src^="' + pluginPrefix + '"]{display:none !important}';
    (document.head || document.documentElement).appendChild(style);
  }

  function open(fileId, force) {
    busy = true;
    return getManifest().then(function (m) {
      return ensureInstalled(m).then(function (entry) {
        if (entry.installed) {
          try { window.sessionStorage.setItem(RELOAD_KEY, entry.id); } catch (e) { throw new Error("cannot finish the install: " + e.message); }
          reloading = true;
          report("installing", "reloading once");
          window.location.reload();
          return "reloading";
        }
        try { window.sessionStorage.removeItem(RELOAD_KEY); } catch (e) {}
        if (!force && panelOpen()) { loadedFor = fileId; hidePanel(); return "already open"; }
        if (force && typeof window["ɵunloadPlugin"] === "function") {
          try { window["ɵunloadPlugin"](entry.id); } catch (e) {}
        }
        return Promise.resolve(window["ɵloadPlugin"]({
          pluginId: entry.id, name: m.name, version: 1, description: m.description, host: m.host, code: m.code,
          allowBackground: false, permissions: m.permissions.slice()
        }, null, undefined)).then(function () { loadedFor = fileId; hidePanel(); return "opened"; });
      });
    }).then(function (what) {
      if (what !== "reloading") report("loaded", what);
    }, function (error) {
      if (error && error.unavailable) return giveUp(error.message);
      failures++;
      report("failed", error && error.message ? error.message : String(error));
      if (failures >= 3) gaveUp = true;
    }).then(function () { busy = false; });
  }

  function tick() {
    if (!wanted || gaveUp || busy || reloading) return;
    var params = new URLSearchParams(window.location.search);
    var fileId = params.get("file-id");
    if (params.get("screen") !== "workspace" || !fileId) return;
    var ctx = window["ɵcontext"];
    if (typeof window["ɵloadPlugin"] !== "function" || !ctx) {
      if (Date.now() - startedAt > RUNTIME_WAIT_MS) giveUp("no plugin runtime");
      return;
    }
    var file = null;
    try { file = ctx.currentFile; } catch (e) {}
    if (!file || file.id !== fileId) {
      if (loadedFor === null && Date.now() - startedAt > RUNTIME_WAIT_MS + WORKSPACE_WAIT_MS) giveUp("workspace not ready");
      return;
    }
    if (loadedFor === fileId) return;
    open(fileId, loadedFor !== null);
  }

  // The hub page asks for the plugin (hub-ai:want, once per page load), queries state (hub-ai:ping),
  // or asks for a re-open (hub-ai:open, Reconnect).
  window.addEventListener("message", function (event) {
    if (event.origin !== hubOrigin || !event.data) return;
    var type = event.data.type;
    if (type === "hub-ai:ping") {
      report(window.__hubAiAutoload.state, window.__hubAiAutoload.detail);
      return;
    }
    if (type === "hub-ai:want") {
      if (wanted) {
        report(window.__hubAiAutoload.state, window.__hubAiAutoload.detail);
        return;
      }
      wanted = true;
      startedAt = Date.now();
    } else if (type === "hub-ai:open") {
      wanted = true;
      gaveUp = false;
      failures = 0;
      startedAt = Date.now();
      // A click may retry an install that did not show up after the reload.
      try { window.sessionStorage.removeItem(RELOAD_KEY); } catch (e) {}
      if (loadedFor !== null) loadedFor = "reopen";
    } else return;
    tick();
  });

  report("waiting", "");
  setInterval(tick, POLL_MS);
  tick();
})();
