// HTML Hub AI plugin UI (served by the hub, framed by Penpot). It only relays messages:
// plugin code (Penpot sandbox) <-> this page via window messages, this page <-> the hub's design page
// via BroadcastChannel("html-hub-design") (same origin as the hub). Every message carries the Penpot fileId.
(function () {
  var CHANNEL = "html-hub-design";
  var channel = new BroadcastChannel(CHANNEL);
  var status = document.getElementById("status");
  var fileId = null;
  // This tab's plugin instance: the hub page addresses its requests to one instance (`to`); others are not ours.
  var instanceId = null;
  // Only the hub page's requests go to the plugin; other tabs' hello/result/selection must not.
  var PAGE_REQUESTS = [
    "summary-request", "preview", "apply", "discard", "cleanup",
    "mcp-context", "mcp-selection", "mcp-export-png", "mcp-apply", "mcp-switch-page",
  ];

  function setStatus(text) { if (status) status.textContent = text; }

  // From the plugin code: forward to the hub page.
  window.addEventListener("message", function (event) {
    var message = event.data;
    if (event.source !== window.parent || !message || typeof message !== "object" || typeof message.type !== "string") return;
    if (message.type === "hello" && typeof message.fileId === "string") {
      fileId = message.fileId;
      if (typeof message.instanceId === "string") instanceId = message.instanceId;
    }
    if (message.type === "result") setStatus(message.ok ? "Done" : "Failed: " + message.error);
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
    else if (message.type === "apply") setStatus("Applying changes");
    window.parent.postMessage(message, "*");
  });
})();
