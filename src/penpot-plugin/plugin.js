// HTML Hub AI plugin code: runs in Penpot's plugin sandbox. Opens the relay UI and answers the
// hub page's requests through it (see ui.js and src/design/ai-bridge.js). Supports chunked async
// execution with progress heartbeats and cancellation so large mutations and exports never disconnect.
import { handleMessage } from "./shapes.js";

const PLUGIN_VERSION = "2.0.0";
const HELLO_MS = 3000;
const state = { cancelledOps: new Set() };
// This plugin run. The same design open in two tabs runs two instances on one channel: the hub page binds to one
// and addresses its requests to it (`to`), so every request runs once.
const INSTANCE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

penpot.ui.open("HTML Hub AI", "/penpot-plugin/ui.html", { width: 280, height: 120 });

function fileId() {
  return penpot.currentFile ? penpot.currentFile.id : null;
}

function detectCapabilities() {
  let localLib = null;
  try { localLib = penpot.library && penpot.library.local; } catch {}
  const hasFn = (obj, key) => {
    try { return Boolean(obj && typeof obj[key] === "function"); } catch { return false; }
  };
  return {
    export: true,
    createPath: hasFn(penpot, "createPath"),
    createShapeFromSvg: hasFn(penpot, "createShapeFromSvg"),
    group: hasFn(penpot, "group"),
    ungroup: hasFn(penpot, "ungroup"),
    uploadMediaData: hasFn(penpot, "uploadMediaData"),
    openPage: hasFn(penpot, "openPage"),
    undoBlock: Boolean(penpot.history && hasFn(penpot.history, "undoBlockBegin")),
    components: hasFn(localLib, "createComponent"),
    libraryColors: hasFn(localLib, "createColor"),
    libraryTypographies: hasFn(localLib, "createTypography"),
    asyncBatch: true,
  };
}

function send(message) {
  penpot.ui.sendMessage({ ...message, fileId: fileId(), instanceId: INSTANCE_ID });
}

function hello() {
  send({
    type: "hello",
    pageId: penpot.currentPage ? penpot.currentPage.id : null,
    pluginVersion: PLUGIN_VERSION,
    capabilities: detectCapabilities(),
  });
}

hello();
setInterval(hello, HELLO_MS);

penpot.on("selectionchange", (ids) => {
  send({ type: "selection", ids: Array.isArray(ids) ? ids : [] });
});

penpot.ui.onMessage((message) => {
  if (message && typeof message === "object" && message.type === "mcp-cancel-op" && typeof message.operationId === "string") {
    state.cancelledOps.add(message.operationId);
    if (message.rollback === false) {
      state.cancelNoRollback = state.cancelNoRollback || new Set();
      state.cancelNoRollback.add(message.operationId);
    }
    return;
  }

  const onProgress = (progress) => {
    send({ type: "progress", ...progress });
    hello();
  };

  Promise.resolve(handleMessage(penpot, message, state, fileId(), INSTANCE_ID, { onProgress })).then((reply) => {
    if (reply) send(reply);
  });
});
