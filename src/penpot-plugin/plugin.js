// HTML Hub AI plugin code: runs in Penpot's plugin sandbox. Opens the relay UI and answers the
// hub page's requests through it (see ui.js and src/design/ai-bridge.js). Nothing is written to the file
// except on `apply`; `preview` only adds one locked group that `discard`/`apply`/`cleanup` remove again.
import { handleMessage } from "./shapes.js";

const HELLO_MS = 3000;
const state = {};
// This plugin run. The same design open in two tabs runs two instances on one channel: the hub page binds to one
// and addresses its requests to it (`to`), so every request runs once.
const INSTANCE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

penpot.ui.open("HTML Hub AI", "/penpot-plugin/ui.html", { width: 280, height: 120 });

function fileId() {
  return penpot.currentFile ? penpot.currentFile.id : null;
}

function send(message) {
  penpot.ui.sendMessage({ ...message, fileId: fileId(), instanceId: INSTANCE_ID });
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
  // A reply is a Promise when pictures must be uploaded to Penpot first.
  Promise.resolve(handleMessage(penpot, message, state, fileId(), INSTANCE_ID)).then((reply) => {
    if (reply) send(reply);
  });
});
