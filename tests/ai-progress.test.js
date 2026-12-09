import { describe, expect, test } from "bun:test";
import { progressLabel, reduceProgress, startProgress, thinkingTail, usageSummary } from "../src/editor/ai-progress.js";

const fold = (events) => events.reduce(reduceProgress, startProgress(1000));

describe("AI progress", () => {
  test("follows a run with a fix round", () => {
    let state = startProgress(1000);
    expect(progressLabel(state)).toBe("Sending to AI…");
    state = reduceProgress(state, { type: "start", model: null, maxRounds: 3 });
    expect(progressLabel(state)).toBe("Starting Claude…");
    state = reduceProgress(state, { type: "round", round: 0, kind: "draft", issues: 0 });
    state = reduceProgress(state, { type: "model", model: "claude-opus-5-5", round: 0 });
    state = reduceProgress(state, { type: "thinking", text: "Planning ", round: 0 });
    state = reduceProgress(state, { type: "thinking", text: "the grid.", round: 0 });
    expect(state.model).toBe("claude-opus-5-5");
    expect(state.thinking[0]).toBe("Planning the grid.");
    expect(progressLabel(state)).toBe("Thinking");
    state = reduceProgress(state, { type: "phase", phase: "writing", round: 0 });
    expect(progressLabel(state)).toBe("Writing the changes");
    state = reduceProgress(state, { type: "phase", phase: "checking", round: 0 });
    expect(progressLabel(state)).toBe("Checking the layout");
    state = reduceProgress(state, { type: "review", round: 0, count: 2, issues: ["a", "b"] });
    expect(progressLabel(state)).toBe("Found 2 layout issues");
    state = reduceProgress(state, { type: "round", round: 1, kind: "fix", issues: 2 });
    expect(progressLabel(state)).toBe("Fixing 2 layout issues · fix 1/2");
    state = reduceProgress(state, { type: "phase", phase: "writing", round: 1 });
    expect(progressLabel(state)).toBe("Writing the changes · fix 1/2");
    state = reduceProgress(state, { type: "thinking", text: "Moving s2.", round: 1 });
    expect(state.thinking).toEqual(["Planning the grid.", "Moving s2."]);
    state = reduceProgress(state, { type: "review", round: 1, count: 0, issues: [] });
    expect(progressLabel(state)).toBe("Finishing…");
    expect(state.rounds).toEqual([
      { round: 0, kind: "draft", fixing: 0, found: 2, sample: ["a", "b"] },
      { round: 1, kind: "fix", fixing: 2, found: 0, sample: [] },
    ]);
  });

  test("waiting in the queue", () => {
    let state = reduceProgress(startProgress(), { type: "queued", ahead: 2 });
    expect(progressLabel(state)).toBe("Waiting in line · 2 requests ahead");
    state = reduceProgress(state, { type: "queued", ahead: 1 });
    expect(progressLabel(state)).toBe("Waiting in line · 1 request ahead");
    state = reduceProgress(state, { type: "conversation", conversation: { id: "c" } });
    state = reduceProgress(state, { type: "start", model: null, maxRounds: 1 });
    expect(progressLabel(state)).toBe("Starting Claude…");
  });

  test("a single-round run has no round counter; the configured model shows from the start", () => {
    const state = fold([{ type: "start", model: "sonnet", maxRounds: 1 }, { type: "round", round: 0, kind: "draft" }]);
    expect(state.model).toBe("sonnet");
    expect(progressLabel(state)).toBe("Thinking");
    expect(fold([{ type: "note", text: "no time" }, { type: "ping" }, { type: "mystery" }]).notes).toEqual(["no time"]);
  });

  test("thinking tail keeps the latest words", () => {
    expect(thinkingTail("  short   text ")).toBe("short text");
    const long = Array.from({ length: 100 }, (_, i) => `word${i}`).join(" ");
    const tail = thinkingTail(long, 50);
    expect(tail.startsWith("…word")).toBe(true);
    expect(tail.endsWith("word99")).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(51);
  });
});

describe("usage summary", () => {
  const now = new Date(2026, 11, 5, 9, 0).getTime();
  const at = (day, hour) => new Date(2026, 11, day, hour, 0).getTime();
  const usage = (fiveHour, sevenDay, extra = {}) => ({
    status: "allowed",
    windows: [
      { name: "five_hour", utilization: fiveHour, resetsAt: at(5, 14), status: "allowed" },
      { name: "seven_day", utilization: sevenDay, resetsAt: at(11, 9), status: "allowed" },
    ],
    ...extra,
  });

  test("shows the busiest window; reset time once it matters", () => {
    expect(usageSummary(usage(0.15, 0.09), now)).toEqual({
      text: "5h limit 15%", level: "ok", percent: 15,
      title: "5h: 15% used, resets 14:00\n7d: 9% used, resets Fri 09:00",
    });
    expect(usageSummary(usage(0.2, 0.85), now)).toMatchObject({ text: "7d limit 85% · resets Fri 09:00", level: "warn" });
  });

  test("a limited window wins and turns the line red", () => {
    const limited = usage(1, 0.4);
    limited.windows[0].status = "rejected";
    expect(usageSummary(limited, now)).toMatchObject({ text: "Usage limit reached · resets 14:00", level: "blocked" });
    expect(usageSummary(usage(0.5, 0.1, { status: "rejected" }), now).level).toBe("blocked");
  });

  test("unknown usage shows nothing", () => {
    expect(usageSummary(null)).toBeNull();
    expect(usageSummary({ status: "allowed", windows: [] })).toBeNull();
  });
});

describe("web research progress", () => {
  test("research events show \"Searching the web…\" until the design phase starts", () => {
    let state = startProgress();
    state = reduceProgress(state, { type: "research", phase: "start" });
    expect(progressLabel(state)).toBe("Searching the web…");
    state = reduceProgress(state, { type: "research", phase: "tool", tool: "WebSearch" });
    state = reduceProgress(state, { type: "research", phase: "tool", tool: "mcp__hub-web__find_logo" });
    expect(progressLabel(state)).toBe("Searching the web… · 2 lookups");
    state = reduceProgress(state, { type: "research", phase: "done", sources: ["https://a.example/"], images: 1, ok: true });
    expect(state.researchSources).toEqual(["https://a.example/"]);
    state = reduceProgress(state, { type: "start", model: "claude-sonnet-5-5", maxRounds: 1 });
    expect(progressLabel(state)).toBe("Starting Claude…");
  });
});

describe("usageSummary warning vs limit", () => {
  const now = Date.parse("2026-12-09T10:00:00Z");
  const windows = (status7d) => ({ windows: [
    { name: "five_hour", utilization: 0.2, status: "allowed", resetsAt: "2026-12-09T11:00:00Z" },
    { name: "seven_day", utilization: 0.85, status: status7d, resetsAt: "2026-12-10T07:00:00Z" },
  ] });

  test("allowed_warning near the limit is a warning, not 'limit reached'", () => {
    const summary = usageSummary(windows("allowed_warning"), now);
    expect(summary.level).toBe("warn");
    expect(summary.text).not.toContain("reached");
    expect(summary.percent).toBe(85);
  });

  test("rejected is 'limit reached'", () => {
    const summary = usageSummary(windows("rejected"), now);
    expect(summary.level).toBe("blocked");
    expect(summary.text).toContain("Usage limit reached");
  });

  test("an overall allowed_warning status is not blocked either", () => {
    expect(usageSummary({ ...windows("allowed"), status: "allowed_warning" }, now).level).toBe("warn");
  });
});
