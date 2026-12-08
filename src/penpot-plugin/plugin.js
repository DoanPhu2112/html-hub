// HTML Hub AI plugin code: runs in Penpot's plugin sandbox. Opens the relay UI and answers the
// hub page's requests through it (see ui.js and src/design/ai-bridge.js).
const HELLO_MS = 3000;

penpot.ui.open("HTML Hub AI", "/penpot-plugin/ui.html", { width: 280, height: 120 });

function fileId() {
  return penpot.currentFile ? penpot.currentFile.id : null;
}

function send(message) {
  penpot.ui.sendMessage({ ...message, fileId: fileId() });
}

function hello() {
  send({ type: "hello", pageId: penpot.currentPage ? penpot.currentPage.id : null });
}

hello();
setInterval(hello, HELLO_MS);

penpot.ui.onMessage((message) => {
  if (!message || typeof message !== "object" || message.fileId !== fileId()) return;
  // Requests are handled from Task 5 on.
  if (message.requestId) send({ type: "result", requestId: message.requestId, ok: false, error: `Unknown request: ${message.type}` });
});
