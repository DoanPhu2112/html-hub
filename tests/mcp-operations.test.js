import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createMcpOperationStore, initMcpOperationsSchema, hashPayload } from "../src/mcp/operations.js";
import { MCP_ERROR_CODES, McpStructuredError } from "../src/mcp/errors.js";

describe("MCP tracked operation store (SQLite)", () => {
  test("tracks QUEUED -> RUNNING -> progress -> SUCCEEDED and persists tempIdMap", () => {
    const db = new Database(":memory:");
    const store = createMcpOperationStore({ db });

    const { reused, operation } = store.createOrReuse({
      userId: "u1",
      slideId: "mobile-app",
      pageId: "pg1",
      action: "apply_design_changes",
      totalActions: 100,
      idempotencyKey: "req-001",
      payloadForHash: { a: 1, b: [2, 3] },
      correlationId: "cor_test1",
    });
    expect(reused).toBe(false);
    expect(operation.status).toBe("QUEUED");
    expect(operation.operationId).toMatch(/^op_/);

    const running = store.markRunning(operation.operationId, "creating");
    expect(running.status).toBe("RUNNING");

    const mid = store.updateProgress(operation.operationId, {
      completedActions: 50,
      totalActions: 100,
      phase: "creating",
      tempIdMap: { board1: "uuid-b1", rect1: "uuid-r1" },
    });
    expect(mid.progress).toBe(50);
    expect(mid.tempIdMap).toEqual({ board1: "uuid-b1", rect1: "uuid-r1" });

    const done = store.complete(operation.operationId, {
      status: "SUCCEEDED",
      completedActions: 100,
      totalActions: 100,
      tempIdMap: { text1: "uuid-t1" },
      result: { addedIds: { board1: "uuid-b1", rect1: "uuid-r1", text1: "uuid-t1" } },
    });
    expect(done.status).toBe("SUCCEEDED");
    expect(done.progress).toBe(100);
    expect(done.tempIdMap).toEqual({ board1: "uuid-b1", rect1: "uuid-r1", text1: "uuid-t1" });
    expect(done.finishedAt).toBeTruthy();

    // User isolation: u2 cannot read or list u1's operations
    expect(store.get("u2", operation.operationId)).toBeNull();
    expect(store.list("u2")).toEqual([]);
    expect(store.list("u1", { slideId: "mobile-app" })).toHaveLength(1);
  });

  test("idempotencyKey replays identical payload and rejects conflicting payload", () => {
    const db = new Database(":memory:");
    const store = createMcpOperationStore({ db });

    const first = store.createOrReuse({
      userId: "u1",
      slideId: "s1",
      action: "apply_design_changes",
      totalActions: 2,
      idempotencyKey: "idem-key-1",
      payloadForHash: { x: 1, y: 2 },
    });
    store.complete(first.operation.operationId, {
      status: "SUCCEEDED",
      completedActions: 2,
      totalActions: 2,
      result: { addedIds: { a: "p1" } },
    });

    // Identical payload (different key order) -> reused
    const replay = store.createOrReuse({
      userId: "u1",
      slideId: "s1",
      action: "apply_design_changes",
      totalActions: 2,
      idempotencyKey: "idem-key-1",
      payloadForHash: { y: 2, x: 1 },
    });
    expect(replay.reused).toBe(true);
    expect(replay.operation.operationId).toBe(first.operation.operationId);
    expect(replay.operation.result).toEqual({ addedIds: { a: "p1" } });

    // Conflicting payload with same key -> throws INVALID_PAYLOAD
    expect(() => store.createOrReuse({
      userId: "u1",
      slideId: "s1",
      action: "apply_design_changes",
      totalActions: 2,
      idempotencyKey: "idem-key-1",
      payloadForHash: { x: 999, y: 2 },
    })).toThrow(McpStructuredError);

    try {
      store.createOrReuse({
        userId: "u1",
        slideId: "s1",
        action: "apply_design_changes",
        totalActions: 2,
        idempotencyKey: "idem-key-1",
        payloadForHash: { x: 999, y: 2 },
      });
    } catch (err) {
      expect(err.code).toBe(MCP_ERROR_CODES.INVALID_PAYLOAD);
      expect(err.details.reason).toBe("idempotency_key_conflict");
    }

    // Another user can reuse the same idempotencyKey independently
    const otherUser = store.createOrReuse({
      userId: "u2",
      slideId: "s1",
      action: "apply_design_changes",
      totalActions: 2,
      idempotencyKey: "idem-key-1",
      payloadForHash: { x: 999 },
    });
    expect(otherUser.reused).toBe(false);
  });

  test("cancels queued/running operations and reconciles stale in-flight rows on restart", async () => {
    const db = new Database(":memory:");
    const store = createMcpOperationStore({ db });

    const q = store.createOrReuse({ userId: "u1", slideId: "s1", action: "apply_design_changes", totalActions: 5 });
    const cancelledQueued = store.cancel("u1", q.operation.operationId);
    expect(cancelledQueued.operation.status).toBe("CANCELLED");

    const r = store.createOrReuse({ userId: "u1", slideId: "s1", action: "apply_design_changes", totalActions: 10 });
    store.markRunning(r.operation.operationId);
    let callbackFired = false;
    store.onCancel(r.operation.operationId, () => { callbackFired = true; });
    const cancelledRunning = store.cancel("u1", r.operation.operationId);
    expect(cancelledRunning.cancelling).toBe(true);
    expect(callbackFired).toBe(true);
    expect(store.isCancelled(r.operation.operationId)).toBe(true);

    // Simulate process restart on the same DB: leftover RUNNING op is marked FAILED
    initMcpOperationsSchema(db);
    const restarted = createMcpOperationStore({ db });
    const afterRestart = restarted.get("u1", r.operation.operationId);
    expect(afterRestart.status).toBe("FAILED");
    expect(afterRestart.error.code).toBe(MCP_ERROR_CODES.PLUGIN_DISCONNECTED);
  });

  test("waitFor returns RUNNING snapshot when promise exceeds waitMs and SUCCEEDED once finished", async () => {
    const db = new Database(":memory:");
    const store = createMcpOperationStore({ db });
    const { operation } = store.createOrReuse({ userId: "u1", slideId: "s1", action: "apply_design_changes", totalActions: 20 });
    store.markRunning(operation.operationId);

    let finish;
    const promise = new Promise((resolve) => { finish = resolve; });
    store.attachPromise(operation.operationId, promise);

    const early = await store.waitFor("u1", operation.operationId, 15);
    expect(early.status).toBe("RUNNING");

    store.complete(operation.operationId, { status: "SUCCEEDED", completedActions: 20, totalActions: 20, result: { ok: true } });
    finish();

    const final = await store.waitFor("u1", operation.operationId, 50);
    expect(final.status).toBe("SUCCEEDED");
    expect(final.result).toEqual({ ok: true });
    expect(hashPayload({ b: 1, a: 2 })).toBe(hashPayload({ a: 2, b: 1 }));
  });
});
