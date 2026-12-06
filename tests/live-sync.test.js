import { describe, expect, test } from "bun:test";
import {
  CLOSE_DELETED, CLOSE_SIGNIN_EXPIRED, LiveSession, backoffDelay, collectChanges, initials, liveUrl, markSynced, syncedFrom, usedFileIds, userColor,
} from "../src/editor/live.js";

const el = (id, version, extra = {}) => ({ id, type: "rectangle", version, ...extra });

describe("what to send", () => {
  test("only elements newer than what the server has", () => {
    const synced = syncedFrom([el("a", 2), el("b", 5)]);
    expect(collectChanges([el("a", 2), el("b", 6), el("c", 1)], synced).map((e) => e.id)).toEqual(["b", "c"]);
    markSynced(synced, [el("b", 6), el("c", 1)]);
    expect(collectChanges([el("a", 2), el("b", 6), el("c", 1)], synced)).toEqual([]);
  });

  test("remote elements marked synced are not echoed; local edits on top still are", () => {
    const synced = syncedFrom([el("a", 1)]);
    markSynced(synced, [el("a", 4)]); // arrived from someone else
    expect(collectChanges([el("a", 4)], synced)).toEqual([]);
    expect(collectChanges([el("a", 5)], synced).map((e) => e.version)).toEqual([5]);
    markSynced(synced, [el("a", 3)]); // an older version never lowers what is known
    expect(synced.get("a")).toBe(4);
  });

  test("deletions are sent like any change", () => {
    const synced = syncedFrom([el("a", 1)]);
    expect(collectChanges([el("a", 2, { isDeleted: true })], synced)).toHaveLength(1);
  });

  test("image files in use", () => {
    expect([...usedFileIds([el("i", 1, { type: "image", fileId: "f1" }), el("j", 1, { type: "image", fileId: "f2", isDeleted: true }), el("r", 1)])]).toEqual(["f1"]);
  });
});

describe("small helpers", () => {
  test("socket URL follows the page's scheme", () => {
    expect(liveUrl("my board", { protocol: "https:", host: "hub.example" })).toBe("wss://hub.example/api/slides/my%20board/live");
    expect(liveUrl("d", { protocol: "http:", host: "localhost:4173" })).toBe("ws://localhost:4173/api/slides/d/live");
  });

  test("colors are stable per person, initials are short", () => {
    expect(userColor(3)).toEqual(userColor(3));
    expect(userColor(3)).not.toEqual(userColor(4));
    expect(initials("Phu Doan")).toBe("PD");
    expect(initials("alex")).toBe("A");
    expect(initials("")).toBe("?");
  });

  test("reconnect backoff grows, is capped and jittered", () => {
    expect(backoffDelay(0, () => 0.5)).toBe(500);
    expect(backoffDelay(1, () => 0.5)).toBe(1000);
    expect(backoffDelay(20, () => 0.5)).toBe(15000);
    expect(backoffDelay(0, () => 0)).toBe(375);
    expect(backoffDelay(0, () => 1)).toBe(625);
  });
});

/** Fake WebSocket + timers: the test drives open/message/close by hand. */
function harness() {
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
    open() { this.onopen?.(); }
    receive(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
    drop(code = 1006) { this.onclose?.({ code }); }
  }
  const timeouts = [];
  const timers = {
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timeouts.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    setInterval: () => ({}),
    clearInterval: () => {},
  };
  const runTimeouts = () => {
    for (const t of timeouts.splice(0)) if (!t.cleared) t.fn();
  };
  const session = new LiveSession({ url: "ws://x/live", WebSocketImpl: FakeSocket, timers });
  const events = [];
  return { session, sockets, timeouts, runTimeouts, events, latest: () => sockets[sockets.length - 1] };
}

describe("LiveSession", () => {
  test("queues messages until a handler is set, then delivers them in order", () => {
    const { session, latest } = harness();
    session.start();
    latest().open();
    latest().receive({ type: "init", epoch: 1 });
    latest().receive({ type: "update", epoch: 1 });
    const seen = [];
    session.setHandler((message) => seen.push(message.type));
    expect(seen).toEqual(["$open", "init", "update"]);
    latest().receive({ type: "status" });
    expect(seen).toEqual(["$open", "init", "update", "status"]);
  });

  test("sends only while open", () => {
    const { session, latest } = harness();
    session.start();
    expect(session.send({ type: "update" })).toBe(false);
    latest().open();
    expect(session.send({ type: "update" })).toBe(true);
    expect(latest().sent).toEqual([{ type: "update" }]);
  });

  test("reconnects after a drop, and tells the handler", () => {
    const { session, sockets, latest, runTimeouts, timeouts } = harness();
    const seen = [];
    session.setHandler((message) => seen.push(message));
    session.start();
    latest().open();
    latest().drop(1006);
    expect(seen.at(-1)).toEqual({ type: "$close", code: 1006, opened: true, attempt: 0 });
    expect(session.send({ type: "x" })).toBe(false);
    expect(timeouts[0].ms).toBeGreaterThan(0);
    runTimeouts();
    expect(sockets).toHaveLength(2);
    latest().drop(1006); // refused before opening
    expect(seen.at(-1)).toMatchObject({ opened: false, attempt: 1 });
    runTimeouts();
    latest().open();
    latest().receive({ type: "init", epoch: 1 });
    expect(session.attempt).toBe(0);
  });

  test("an expired sign-in reconnects at once; a deleted drawing stops", () => {
    const { session, sockets, latest, runTimeouts, timeouts } = harness();
    session.setHandler(() => {});
    session.start();
    latest().open();
    latest().drop(CLOSE_SIGNIN_EXPIRED);
    expect(timeouts[0].ms).toBe(0);
    runTimeouts();
    latest().open();
    latest().drop(CLOSE_DELETED);
    expect(timeouts).toHaveLength(0);
    expect(sockets).toHaveLength(2);
    expect(session.state).toBe("stopped");
  });

  test("roundTrip resolves on the matching pong, false when the connection drops", async () => {
    const { session, latest } = harness();
    session.setHandler(() => {});
    session.start();
    latest().open();
    const done = session.roundTrip();
    const ping = latest().sent.at(-1);
    expect(ping.type).toBe("ping");
    latest().receive({ type: "pong", id: "other" });
    latest().receive({ type: "pong", id: ping.id });
    expect(await done).toBe(true);

    const lost = session.roundTrip();
    latest().drop();
    expect(await lost).toBe(false);
    expect(await session.roundTrip()).toBe(false); // not connected
  });

  test("stop closes the socket and does not reconnect", () => {
    const { session, sockets, latest, timeouts } = harness();
    session.setHandler(() => {});
    session.start();
    latest().open();
    const socket = latest();
    session.stop();
    expect(socket.closed).toBe(true);
    socket.drop();
    expect(timeouts).toHaveLength(0);
    expect(sockets).toHaveLength(1);
  });
});
