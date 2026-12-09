// HTML Hub AI plugin UI (served by the hub, framed by Penpot). Relays messages:
// plugin code (Penpot sandbox) <-> this page via window messages, this page <-> the hub's design page
// via BroadcastChannel("html-hub-design") (same origin as the hub). Every message carries the Penpot fileId.
// Also offloads fast native btoa() base64 encoding for exported screenshot bytes when present.
(function () {
  var CHANNEL = "html-hub-design";
  var channel = new BroadcastChannel(CHANNEL);
  var status = document.getElementById("status");
  var fileId = null;
  var instanceId = null;
  var PAGE_REQUESTS = [
    "summary-request", "preview", "apply", "discard", "cleanup",
    "mcp-ping", "mcp-context", "mcp-selection", "mcp-export-png", "mcp-export-batch",
    "mcp-apply", "mcp-switch-page", "mcp-shape", "mcp-shape-tree", "mcp-search",
    "mcp-context-diff", "mcp-canvas-bounds", "mcp-assets-used", "mcp-cancel-op",
    "mcp-create-frame", "mcp-auto-layout", "mcp-group", "mcp-ungroup",
    "mcp-duplicate", "mcp-reorder", "mcp-align", "mcp-distribute",
    "mcp-resize-to-fit", "mcp-set-interaction",
    "mcp-components-list", "mcp-component-get", "mcp-component-create",
    "mcp-component-instantiate", "mcp-component-variant",
    "mcp-tokens-read", "mcp-tokens-sync",
  ];

  function setStatus(text) { if (status) status.textContent = text; }

  function fastBytesToBase64(bytes) {
    var arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var binary = "";
    for (var i = 0; i < arr.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, arr.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  function hydrateBytes(data) {
    if (!data || typeof data !== "object") return data;
    if (data._rawBytes && typeof btoa === "function") {
      data.base64 = fastBytesToBase64(data._rawBytes);
      delete data._rawBytes;
    }
    if (Array.isArray(data.exports)) {
      for (var i = 0; i < data.exports.length; i++) {
        hydrateBytes(data.exports[i]);
      }
    }
    return data;
  }

  // From the plugin code: forward to the hub page.
  window.addEventListener("message", function (event) {
    var message = event.data;
    if (event.source !== window.parent || !message || typeof message !== "object" || typeof message.type !== "string") return;
    if (message.type === "hello" && typeof message.fileId === "string") {
      fileId = message.fileId;
      if (typeof message.instanceId === "string") instanceId = message.instanceId;
    }
    if (message.type === "result") {
      if (message.ok && message.data) hydrateBytes(message.data);
      setStatus(message.ok ? "Done" : "Failed: " + message.error);
    } else if (message.type === "progress" && typeof message.progress === "number") {
      setStatus("Working (" + Math.round(message.progress) + "%)");
    }
    channel.postMessage(message);
  });

  // From the hub page: forward to the plugin code, only for this file.
  channel.addEventListener("message", function (event) {
    var message = event.data;
    if (!message || typeof message !== "object" || typeof message.type !== "string" || !fileId || message.fileId !== fileId) return;
    if (PAGE_REQUESTS.indexOf(message.type) === -1 && message.type !== "page-hello") return;
    if (message.type === "page-hello") {
      setStatus("Connected to the hub page");
      return;
    }
    if (!instanceId || message.to !== instanceId) return;
    if (message.type === "preview") setStatus("Preview shown (not applied)");
    else if (message.type === "discard" || message.type === "cleanup") setStatus("Connected to the hub page");
    else if (message.type === "apply" || message.type === "mcp-apply") setStatus("Applying changes");
    window.parent.postMessage(message, "*");
  });
})();
