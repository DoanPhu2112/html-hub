// HTML Hub AI plugin UI (served by the hub, framed by Penpot). It only relays messages:
// plugin code (Penpot sandbox) <-> this page via window messages, this page <-> the hub's design page
// via BroadcastChannel("html-hub-design") (same origin as the hub). Every message carries the Penpot fileId.
(function () {
  var CHANNEL = "html-hub-design";
  var channel = new BroadcastChannel(CHANNEL);
  var status = document.getElementById("status");
  var fileId = null;

  function setStatus(text) { if (status) status.textContent = text; }

  // From the plugin code: forward to the hub page.
  window.addEventListener("message", function (event) {
    var message = event.data;
    if (event.source !== window.parent || !message || typeof message !== "object" || typeof message.type !== "string") return;
    if (message.type === "hello" && typeof message.fileId === "string") fileId = message.fileId;
    if (message.type === "result") setStatus(message.ok ? "Done" : "Failed: " + message.error);
    channel.postMessage(message);
  });

  // From the hub page: forward to the plugin code, only for this file.
  channel.addEventListener("message", function (event) {
    var message = event.data;
    if (!message || typeof message !== "object" || typeof message.type !== "string" || !fileId || message.fileId !== fileId) return;
    if (message.type === "page-hello") {
      setStatus("Connected to the hub page");
      return;
    }
    if (message.type === "preview") setStatus("Preview shown (not applied)");
    else if (message.type === "discard" || message.type === "cleanup") setStatus("Connected to the hub page");
    else if (message.type === "apply") setStatus("Applying changes");
    window.parent.postMessage(message, "*");
  });
})();
