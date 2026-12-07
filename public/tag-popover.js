// Floating tag picker shared by the list (the "+" after a file's tags) and the graph's context menu.
// Lists every tag with a check for the chosen ones; the field at the bottom searches, and creates a
// tag when nothing matches. Each pick is saved right away through `onChange`.

const STYLE = `
  .tag-popover { position: fixed; z-index: 60; width: 260px; background: #fff; border: 1px solid #d0d7de; border-radius: 8px; box-shadow: 0 8px 24px rgba(31,35,40,.18); font: 14px Arial, Helvetica, sans-serif; color: #24292f; overflow: hidden; }
  .tag-popover[hidden] { display: none; }
  .tag-popover .tpo-head { padding: 8px 10px 6px; font-size: 12px; color: #57606a; border-bottom: 1px solid #eaeef2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tag-popover ul { list-style: none; margin: 0; padding: 4px; max-height: 240px; overflow-y: auto; }
  .tag-popover li button { width: 100%; display: grid; grid-template-columns: 16px 10px minmax(0, 1fr) auto; gap: 8px; align-items: center; border: 0; background: none; padding: 6px 8px; border-radius: 5px; cursor: pointer; text-align: left; font: inherit; color: inherit; }
  .tag-popover li button:hover, .tag-popover li button.active { background: #f3f4f6; }
  .tag-popover li button:disabled { opacity: .5; cursor: progress; }
  .tag-popover .check { color: #0969da; font-weight: 700; }
  .tag-popover .dot { width: 10px; height: 10px; border-radius: 50%; }
  .tag-popover .count { color: #8c959f; font-size: 12px; }
  .tag-popover .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tag-popover .create { grid-template-columns: 16px minmax(0, 1fr); color: #0969da; }
  .tag-popover .hint { padding: 6px 8px; color: #8c959f; font-size: 13px; }
  .tag-popover .tpo-new { border-top: 1px solid #eaeef2; padding: 6px; }
  .tag-popover input { width: 100%; height: 32px; border: 1px solid #d0d7de; border-radius: 6px; padding: 0 9px; font: inherit; box-sizing: border-box; }
`;
const NEUTRAL = "#8c959f";

let popover = null; // the one open popover: { el, state, close }

/**
 * Opens the picker next to `anchor` (a DOMRect or { left, top, right, bottom }).
 * - allTags: [{ name, color, count }] known tags; selected: the file's tag names.
 * - onChange(nextTags) saves and resolves to { selected, allTags } (the saved state), or null
 *   when saving failed (the pick is then undone).
 */
export function openTagPopover({ anchor, title = "", allTags, selected, onChange, onClose = () => {} }) {
  closeTagPopover();
  ensureStyle();
  const el = document.createElement("div");
  el.className = "tag-popover";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", "Tags");
  el.innerHTML = `${title ? `<div class="tpo-head">${escapeHtml(title)}</div>` : ""}<ul role="listbox" aria-multiselectable="true"></ul>
    <div class="tpo-new"><input maxlength="40" placeholder="Search or type a new tag…" autocomplete="off" aria-label="Search or create a tag"></div>`;
  document.body.appendChild(el);
  const list = el.querySelector("ul");
  const input = el.querySelector("input");
  const state = { allTags: [...allTags], selected: [...selected], active: 0, busy: false };

  const options = () => {
    const query = input.value.trim().replace(/\s+/g, " ");
    const lower = query.toLowerCase();
    const known = state.allTags.map((tag) => ({ name: tag.name, color: tag.color, count: tag.count }));
    for (const name of state.selected) if (!known.some((tag) => tag.name.toLowerCase() === name.toLowerCase())) known.push({ name, color: NEUTRAL, count: 0 });
    const result = known.filter((tag) => !lower || tag.name.toLowerCase().includes(lower)).map((tag) => ({ ...tag, create: false }));
    if (query && !known.some((tag) => tag.name.toLowerCase() === lower)) result.push({ name: query, create: true });
    return result;
  };

  const render = () => {
    const chosen = new Set(state.selected.map((name) => name.toLowerCase()));
    const items = options();
    state.active = Math.min(state.active, Math.max(0, items.length - 1));
    list.innerHTML = items.length
      ? items.map((tag, index) => tag.create
        ? `<li><button type="button" class="create${index === state.active ? " active" : ""}" data-tag="${escapeAttr(tag.name)}" ${state.busy ? "disabled" : ""}><span>+</span><span class="name">Create tag “${escapeHtml(tag.name)}”</span></button></li>`
        : `<li><button type="button" role="option" aria-selected="${chosen.has(tag.name.toLowerCase())}" class="${index === state.active ? "active" : ""}" data-tag="${escapeAttr(tag.name)}" ${state.busy ? "disabled" : ""}>
            <span class="check">${chosen.has(tag.name.toLowerCase()) ? "✓" : ""}</span><span class="dot" style="background:${escapeAttr(tag.color)}"></span><span class="name">${escapeHtml(tag.name)}</span><span class="count">${tag.count || ""}</span></button></li>`).join("")
      : '<li class="hint">No tags yet. Type a name below to create one.</li>';
    list.querySelector("button.active")?.scrollIntoView({ block: "nearest" });
  };

  const toggle = async (name) => {
    if (state.busy) return;
    const has = state.selected.some((tag) => tag.toLowerCase() === name.toLowerCase());
    const previous = state.selected;
    state.selected = has ? previous.filter((tag) => tag.toLowerCase() !== name.toLowerCase()) : [...previous, name];
    state.busy = true;
    input.value = "";
    state.active = 0;
    render();
    const saved = await onChange(state.selected).catch(() => null);
    state.busy = false;
    if (saved) {
      state.selected = [...saved.selected];
      if (saved.allTags) state.allTags = [...saved.allTags];
    } else {
      state.selected = previous;
    }
    if (popover?.el === el) {
      render();
      input.focus();
    }
  };

  list.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-tag]");
    if (button) toggle(button.dataset.tag);
  });
  input.addEventListener("input", () => { state.active = 0; render(); });
  input.addEventListener("keydown", (event) => {
    const buttons = [...list.querySelectorAll("button[data-tag]")];
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      state.active = (state.active + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % Math.max(1, buttons.length);
      render();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const button = buttons[state.active];
      if (button) toggle(button.dataset.tag);
    }
  });

  // Close on Esc (before page-level Esc handlers), a click outside, or scrolling/resizing the page.
  const onKey = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeTagPopover();
  };
  const onPointer = (event) => { if (!el.contains(event.target)) closeTagPopover(); };
  const onScroll = (event) => { if (!el.contains(event.target)) closeTagPopover(); };
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("pointerdown", onPointer, true);
  document.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", closeTagPopover);

  popover = {
    el,
    close() {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", closeTagPopover);
      el.remove();
      onClose();
    },
  };

  render();
  place(el, anchor);
  input.focus();
  return popover;
}

export function closeTagPopover() {
  const current = popover;
  popover = null;
  current?.close();
}

/** Below the anchor, left-aligned; above it when there is no room below; kept inside the window. */
function place(el, anchor) {
  const box = el.getBoundingClientRect();
  const margin = 6;
  let top = anchor.bottom + margin;
  if (top + box.height > window.innerHeight - margin) top = Math.max(margin, anchor.top - margin - box.height);
  const left = Math.min(Math.max(margin, anchor.left), window.innerWidth - box.width - margin);
  el.style.top = `${top}px`;
  el.style.left = `${left}px`;
}

function ensureStyle() {
  if (document.getElementById("tag-popover-style")) return;
  const style = document.createElement("style");
  style.id = "tag-popover-style";
  style.textContent = STYLE;
  document.head.appendChild(style);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, "&#96;");
}
