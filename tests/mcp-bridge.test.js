import { describe, expect, test } from "bun:test";
import { McpBridgeError, createMcpBridge } from "../src/mcp/bridge.js";

function fakeWs(data) {
  const sent = [];
  return {
    data,
    sent,
    closed: false,
    send(text) { sent.push(JSON.parse(text)); },
    close() { this.closed = true; },
  };
}

describe("MCP WebSocket bridge", () => {
  test("isolates tabs per user and picks most recently active connected tab by default", async () => {
    let clock = 1000;
    const bridge = createMcpBridge({ now: () => clock, publicOrigin: "https://hub.example" });

    const aliceTab1 = fakeWs({ kind: "mcp-bridge", userId: "alice", tabId: "t1", slideId: "design-a", penpotFileId: "f1", title: "Design A" });
    const aliceTab2 = fakeWs({ kind: "mcp-bridge", userId: "alice", tabId: "t2", slideId: "design-b", penpotFileId: "f2", title: "Design B" });
    const bobTab = fakeWs({ kind: "mcp-bridge", userId: "bob", tabId: "tb", slideId: "design-bob", penpotFileId: "fb", title: "Bob Design" });

    bridge.websocket.open(aliceTab1);
    bridge.websocket.message(aliceTab1, JSON.stringify({ type: "status", pluginConnected: true }));
    clock += 100;
    bridge.websocket.open(aliceTab2);
    bridge.websocket.message(aliceTab2, JSON.stringify({ type: "status", pluginConnected: true }));
    bridge.websocket.open(bobTab);
    bridge.websocket.message(bobTab, JSON.stringify({ type: "status", pluginConnected: true }));

    // Bob cannot see or target Alice's tabs
    expect(bridge.listTabs("bob").map((t) => t.slideId)).toEqual(["design-bob"]);
    await expect(bridge.request("bob", { slideId: "design-a", action: "mcp-context" })).rejects.toBeInstanceOf(McpBridgeError);

    // Alice's default tab is tab2 (most recent)
    expect(bridge.listTabs("alice").find((t) => t.isDefault).slideId).toBe("design-b");

    // Focusing tab1 switches default to tab1
    clock += 100;
    bridge.websocket.message(aliceTab1, JSON.stringify({ type: "active" }));
    expect(bridge.listTabs("alice").find((t) => t.isDefault).slideId).toBe("design-a");

    // Request dispatches to tab1 and resolves on matching response
    const pending = bridge.request("alice", { action: "mcp-context", payload: { maxShapes: 100 } });
    expect(aliceTab1.sent).toHaveLength(1);
    const req = aliceTab1.sent[0];
    expect(req.action).toBe("mcp-context");
    bridge.websocket.message(aliceTab1, JSON.stringify({ type: "response", requestId: req.requestId, ok: true, data: { shapes: [] } }));
    const res = await pending;
    expect(res.slideId).toBe("design-a");
    expect(res.data).toEqual({ shapes: [] });
  });

  test("serializes write requests per slideId", async () => {
    const bridge = createMcpBridge();
    const ws = fakeWs({ kind: "mcp-bridge", userId: "alice", tabId: "t1", slideId: "design-a", title: "A" });
    bridge.websocket.open(ws);
    bridge.websocket.message(ws, JSON.stringify({ type: "status", pluginConnected: true }));

    const p1 = bridge.request("alice", { slideId: "design-a", action: "mcp-apply", payload: { n: 1 }, serialize: true });
    const p2 = bridge.request("alice", { slideId: "design-a", action: "mcp-apply", payload: { n: 2 }, serialize: true });

    await Bun.sleep(0);
    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0].payload.n).toBe(1);

    bridge.websocket.message(ws, JSON.stringify({ type: "response", requestId: ws.sent[0].requestId, ok: true, data: { step: 1 } }));
    const r1 = await p1;
    expect(r1.data.step).toBe(1);

    await Bun.sleep(0);
    expect(ws.sent).toHaveLength(2);
    expect(ws.sent[1].payload.n).toBe(2);
    bridge.websocket.message(ws, JSON.stringify({ type: "response", requestId: ws.sent[1].requestId, ok: true, data: { step: 2 } }));
    const r2 = await p2;
    expect(r2.data.step).toBe(2);
  });

  test("rejects pending requests on disconnect and timeout", async () => {
    const bridge = createMcpBridge({ defaultTimeoutMs: 40 });
    const ws = fakeWs({ kind: "mcp-bridge", userId: "alice", tabId: "t1", slideId: "design-a", title: "A" });
    bridge.websocket.open(ws);
    bridge.websocket.message(ws, JSON.stringify({ type: "status", pluginConnected: true }));

    // Timeout
    await expect(bridge.request("alice", { slideId: "design-a", action: "mcp-context", timeoutMs: 25 })).rejects.toThrow(/did not respond/);

    // Disconnect while in-flight
    const inflight = bridge.request("alice", { slideId: "design-a", action: "mcp-context", timeoutMs: 5000 });
    bridge.websocket.close(ws);
    await expect(inflight).rejects.toThrow(/closed/);
  });

  test("openDesign prefers a hub tab, navigates it, waits for plugin ready, and isolates users", async () => {
    const bridge = createMcpBridge({ publicOrigin: "https://hub.example" });
    const aliceDesign = fakeWs({ kind: "mcp-bridge", role: "design", userId: "alice", tabId: "d1", slideId: "design-a", title: "Design A" });
    const aliceHub = fakeWs({ kind: "mcp-bridge", role: "hub", userId: "alice", tabId: "h1", slideId: null, title: "HTML Hub" });
    const bobHub = fakeWs({ kind: "mcp-bridge", role: "hub", userId: "bob", tabId: "bh1", slideId: null, title: "HTML Hub" });

    bridge.websocket.open(aliceDesign);
    bridge.websocket.message(aliceDesign, JSON.stringify({ type: "status", pluginConnected: true }));
    bridge.websocket.open(aliceHub);
    bridge.websocket.open(bobHub);

    // Already open returns immediately without navigation
    const already = await bridge.openDesign("alice", { slideId: "design-a", title: "Design A", waitForReadyMs: 100 });
    expect(already.status).toBe("already_open");
    expect(aliceHub.sent).toHaveLength(0);

    // Opening another design navigates the hub tab (not the open design tab) and resolves once the new tab connects
    const opening = bridge.openDesign("alice", { slideId: "design-b", title: "Design B", waitForReadyMs: 500 });
    expect(aliceHub.sent).toEqual([{ type: "navigate", url: "/design/design-b", slideId: "design-b" }]);
    expect(aliceDesign.sent).toHaveLength(0);
    expect(bobHub.sent).toHaveLength(0);

    const newDesignTab = fakeWs({ kind: "mcp-bridge", role: "design", userId: "alice", tabId: "d2", slideId: "design-b", title: "Design B" });
    bridge.websocket.open(newDesignTab);
    bridge.websocket.message(newDesignTab, JSON.stringify({ type: "status", pluginConnected: true }));

    const result = await opening;
    expect(result).toMatchObject({ slideId: "design-b", status: "opened", pluginConnected: true });

    // If user has no browser tabs at all, openDesign fails cleanly (never touches another user's hub tab)
    await expect(bridge.openDesign("charlie", { slideId: "design-b", waitForReadyMs: 50 })).rejects.toThrow(/No HTML Hub browser tab/);
  });

  test("openDesign refuses to navigate away from a design tab blocked by an open preview", async () => {
    const bridge = createMcpBridge({ publicOrigin: "https://hub.example" });
    const aliceDesign = fakeWs({ kind: "mcp-bridge", role: "design", userId: "alice", tabId: "d1", slideId: "design-a", title: "Design A" });
    bridge.websocket.open(aliceDesign);
    bridge.websocket.message(aliceDesign, JSON.stringify({ type: "status", pluginConnected: true }));

    await expect(bridge.openDesign("alice", {
      slideId: "design-b",
      title: "Design B",
      waitForReadyMs: 50,
      canNavigateTab: () => false,
    })).rejects.toThrow(/AI Chat preview/);
  });
});
