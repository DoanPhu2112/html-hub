// HTML Hub AI plugin code: runs in Penpot's plugin sandbox. Opens the relay UI and answers the
// hub page's requests through it (see ui.js and src/design/ai-bridge.js). Nothing is written to the file
// except on `apply`; `preview` only adds one locked group that `discard`/`apply`/`cleanup` remove again.
import { handleRequest } from "./shapes.js";

const HELLO_MS = 3000;
const state = {};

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

penpot.on("selectionchange", (ids) => {
  send({ type: "selection", ids: Array.isArray(ids) ? ids : [] });
});

penpot.ui.onMessage((message) => {
  if (!message || typeof message !== "object" || message.fileId !== fileId()) return;
  const requestId = message.requestId;
  try {
    const data = handleRequest(penpot, message, state);
    if (requestId) send({ type: "result", requestId, ok: true, data });
  } catch (error) {
    if (requestId) send({ type: "result", requestId, ok: false, error: error && error.message ? error.message : String(error) });
  }
});
