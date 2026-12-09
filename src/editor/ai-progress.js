// Turns the server's AI progress events (POST /api/slides/:id/ai with Accept: application/x-ndjson)
// into what the chat shows while the AI works: model, round, phase and a compact thinking tail.
// Pure, so it can be unit-tested.

export function startProgress(now = Date.now()) {
  return { startedAt: now, model: null, maxRounds: 1, round: 0, kind: "draft", phase: "sending", rounds: [], thinking: [], notes: [] };
}

/** Folds one event into the state; unknown events leave it unchanged. */
export function reduceProgress(state, event) {
  switch (event?.type) {
    case "queued":
      return { ...state, phase: "queued", ahead: event.ahead };
    case "start":
      return { ...state, model: event.model || state.model, maxRounds: Math.max(1, event.maxRounds || 1), phase: "starting" };
    case "round":
      return {
        ...state,
        round: event.round,
        kind: event.kind,
        phase: "thinking",
        rounds: [...state.rounds.filter((item) => item.round !== event.round), { round: event.round, kind: event.kind, fixing: event.issues || 0, found: null }],
      };
    case "model":
      return { ...state, model: event.model || state.model };
    case "thinking": {
      const thinking = [...state.thinking];
      thinking[event.round ?? state.round] = (thinking[event.round ?? state.round] || "") + (event.text || "");
      return { ...state, thinking, phase: state.phase === "starting" || state.phase === "sending" ? "thinking" : state.phase };
    }
    case "phase":
      return { ...state, phase: event.phase };
    case "review":
      return {
        ...state,
        phase: event.count ? "reviewed" : "finishing",
        rounds: state.rounds.map((item) => (item.round === event.round ? { ...item, found: event.count, sample: event.issues || [] } : item)),
      };
    case "note":
      return { ...state, notes: [...state.notes, event.text] };
    // Web research before a design turn: start, one "tool" per lookup, then done (with its sources).
    case "research":
      if (event.phase === "done") return { ...state, researchSources: Array.isArray(event.sources) ? event.sources : [] };
      return { ...state, phase: "researching", lookups: (state.lookups || 0) + (event.phase === "tool" ? 1 : 0) };
    default:
      return state;
  }
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * One short line: what is happening now, e.g. "Fixing 2 layout issues · fix 1/2". The fix counter
 * only appears in fix rounds: most answers need a single round and should not look like "1 of 3".
 */
export function progressLabel(state) {
  const round = state.round > 0 ? ` · fix ${state.round}/${state.maxRounds - 1}` : "";
  const current = state.rounds.find((item) => item.round === state.round);
  switch (state.phase) {
    case "sending":
      return "Sending to AI…";
    case "queued":
      return `Waiting in line · ${plural(state.ahead || 1, "request")} ahead`;
    case "starting":
      return "Starting Claude…";
    case "researching":
      return `Searching the web…${state.lookups ? ` · ${plural(state.lookups, "lookup")}` : ""}`;
    case "thinking":
      return `${state.kind === "fix" && current?.fixing ? `Fixing ${plural(current.fixing, "layout issue")}` : "Thinking"}${round}`;
    case "writing":
      return `Writing the changes${round}`;
    case "checking":
      return `Checking the layout${round}`;
    case "reviewed":
      return `Found ${plural(current?.found || 0, "layout issue")}${round}`;
    case "finishing":
      return "Finishing…";
    default:
      return `Working${round}`;
  }
}

/** The end of the current round's thinking, cut at a word, so the chat shows only the latest idea. */
export function thinkingTail(text, max = 220) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const tail = clean.slice(-max);
  const space = tail.indexOf(" ");
  return `…${space > 0 && space < 40 ? tail.slice(space + 1) : tail}`;
}

const WINDOW_LABELS = { five_hour: "5h", seven_day: "7d", seven_day_opus: "7d Opus", seven_day_sonnet: "7d Sonnet" };
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function formatReset(ms, now) {
  const at = new Date(ms);
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return new Date(now).toDateString() === at.toDateString() ? time : `${WEEKDAYS[at.getDay()]} ${time}`;
}

/**
 * The subscription usage line for the chat footer: the busiest window ("5h limit 42%"), with the
 * reset time once it matters. level is "ok", "warn" (≥ 80 %) or "blocked". null when unknown.
 */
export function usageSummary(usage, now = Date.now()) {
  const windows = Array.isArray(usage?.windows) ? usage.windows.filter((item) => Number.isFinite(item?.utilization)) : [];
  if (windows.length === 0) return null;
  const label = (item) => WINDOW_LABELS[item.name] || String(item.name).replace(/_/g, " ");
  const busiest = windows.reduce((top, item) => (item.utilization > top.utilization ? item : top));
  // The CLI reports "allowed", "allowed_warning" (close to the limit) or "rejected" (limit reached).
  const isBlocked = (status) => typeof status === "string" && !status.startsWith("allowed");
  const limited = windows.find((item) => isBlocked(item.status));
  const blocked = Boolean(limited) || isBlocked(usage.status);
  const main = limited || busiest;
  const percent = Math.round(main.utilization * 100);
  const level = blocked ? "blocked" : main.utilization >= 0.8 ? "warn" : "ok";
  const resets = main.resetsAt ? formatReset(main.resetsAt, now) : null;
  const text = blocked
    ? `Usage limit reached${resets ? ` · resets ${resets}` : ""}`
    : `${label(main)} limit ${percent}%${level === "warn" && resets ? ` · resets ${resets}` : ""}`;
  const title = windows
    .map((item) => `${label(item)}: ${Math.round(item.utilization * 100)}% used${item.resetsAt ? `, resets ${formatReset(item.resetsAt, now)}` : ""}`)
    .join("\n");
  return { text, level, percent, title };
}
