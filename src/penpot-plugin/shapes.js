// Pure shape logic of the HTML Hub AI Penpot plugin: summarize the current page, apply changes
// (synchronously for AI Chat preview/apply and chunked-async with progress/cancel/rollback for MCP),
// export validated screenshots, and serve rich normalized design context.
// Takes the `penpot` global as a parameter (no globals, no secrets) so it can be tested with an in-memory fake.

export const PREVIEW_NAME = "AI preview — not applied";
export const MAX_SHAPES = 2000;
export const MAX_TEXT = 2000;
export const IMAGE_META_KEY = "html-hub:image-meta";
const ROOT_ID = "00000000-0000-0000-0000-000000000000";
const TYPE_FROM_PENPOT = { board: "board", rectangle: "rect", ellipse: "ellipse", text: "text", group: "group" };
const RICH_TYPE_FROM_PENPOT = {
  ...TYPE_FROM_PENPOT,
  path: "path",
  "svg-raw": "svg",
  bool: "boolean",
  image: "image",
  frame: "board",
};
const ALIGNS = ["start", "center", "end", "stretch", "space-between"];
const TEXT_ALIGNS = ["left", "center", "right", "justify"];
const MAX_REVISIONS_PER_PAGE = 20;

const int = (value) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined);
const clean = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const num = (value) => {
  const parsed = typeof value === "number" ? value : parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};
const round2 = (value) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) / 100 : undefined);

function defaultYield() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function parentIdOf(shape) {
  const id = shape && shape.parent && shape.parent.id;
  return id && id !== ROOT_ID ? id : undefined;
}

function componentIdOf(shape) {
  if (!shape) return undefined;
  if (typeof shape.componentId === "string" && shape.componentId) return shape.componentId;
  try {
    if (typeof shape.component === "function") {
      const comp = shape.component();
      if (comp && comp.id) return comp.id;
    }
  } catch {}
  return undefined;
}

function readImageMeta(shape) {
  if (!shape || typeof shape.getPluginData !== "function") return null;
  try {
    const raw = shape.getPluginData(IMAGE_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Ids of the preview group and everything inside it. */
function previewIds(shapes) {
  const byId = new Map(shapes.map((shape) => [shape.id, shape]));
  const inside = new Map();
  const check = (shape) => {
    if (inside.has(shape.id)) return inside.get(shape.id);
    inside.set(shape.id, false); // guards against cycles
    const parent = byId.get(parentIdOf(shape));
    const result = (shape.type === "group" && shape.name === PREVIEW_NAME) || (parent ? check(parent) : false);
    inside.set(shape.id, result);
    return result;
  };
  shapes.forEach(check);
  return new Set([...inside].filter(([, flag]) => flag).map(([id]) => id));
}

function layoutOf(shape, rich = false) {
  const flex = shape.flex;
  if (flex) {
    const direction = String(flex.dir || "").startsWith("column") ? "column" : String(flex.dir || "").startsWith("row") ? "row" : undefined;
    const base = {
      type: rich ? "flex" : undefined,
      direction,
      gap: int(direction === "column" ? flex.rowGap : flex.columnGap),
      padding: int(flex.topPadding),
      alignItems: ALIGNS.includes(flex.alignItems) ? flex.alignItems : undefined,
      justifyContent: ALIGNS.includes(flex.justifyContent) ? flex.justifyContent : undefined,
    };
    if (rich) {
      base.rowGap = int(flex.rowGap);
      base.columnGap = int(flex.columnGap);
      base.paddingTop = int(flex.topPadding);
      base.paddingRight = int(flex.rightPadding);
      base.paddingBottom = int(flex.bottomPadding);
      base.paddingLeft = int(flex.leftPadding);
      if (flex.wrap) base.wrap = String(flex.wrap);
    }
    return clean(base);
  }
  if (rich && shape.grid) {
    return clean({
      type: "grid",
      rowGap: int(shape.grid.rowGap),
      columnGap: int(shape.grid.columnGap),
      rows: Array.isArray(shape.grid.rows) ? shape.grid.rows.length : undefined,
      columns: Array.isArray(shape.grid.columns) ? shape.grid.columns.length : undefined,
    });
  }
  return undefined;
}

function normalizeFills(shape, meta) {
  if (!Array.isArray(shape.fills) || !shape.fills.length) return [];
  const out = [];
  for (const raw of shape.fills) {
    if (!raw || typeof raw !== "object") continue;
    const opacity = round2(num(raw.fillOpacity) ?? 1);
    if (raw.fillImage && typeof raw.fillImage === "object") {
      out.push(clean({
        type: "image",
        imageId: (meta && meta.imageId) || raw.fillImage.id || undefined,
        penpotMediaId: raw.fillImage.id || undefined,
        name: raw.fillImage.name || undefined,
        sourceUrl: (meta && meta.sourceUrl) || undefined,
        width: int(raw.fillImage.width ?? (meta && meta.naturalWidth)),
        height: int(raw.fillImage.height ?? (meta && meta.naturalHeight)),
        mtype: raw.fillImage.mtype || undefined,
        fit: (meta && meta.fit) || "cover",
        opacity,
      }));
    } else if (raw.fillColorGradient && typeof raw.fillColorGradient === "object") {
      const g = raw.fillColorGradient;
      out.push(clean({
        type: "gradient",
        gradientType: g.type || "linear",
        startX: round2(num(g.startX)),
        startY: round2(num(g.startY)),
        endX: round2(num(g.endX)),
        endY: round2(num(g.endY)),
        stops: Array.isArray(g.stops)
          ? g.stops.map((s) => clean({ color: s.color, opacity: round2(num(s.opacity)), offset: round2(num(s.offset)) }))
          : undefined,
        opacity,
      }));
    } else if (typeof raw.fillColor === "string") {
      out.push(clean({
        type: "solid",
        color: raw.fillColor,
        opacity,
      }));
    }
  }
  return out;
}

function normalizeStrokes(shape) {
  if (!Array.isArray(shape.strokes) || !shape.strokes.length) return undefined;
  const out = shape.strokes
    .filter((s) => s && typeof s === "object")
    .map((s) => clean({
      color: s.strokeColor,
      width: round2(num(s.strokeWidth)),
      opacity: round2(num(s.strokeOpacity)),
      style: s.strokeStyle,
      alignment: s.strokeAlignment,
    }));
  return out.length ? out : undefined;
}

function normalizeShadows(shape) {
  if (!Array.isArray(shape.shadows) || !shape.shadows.length) return undefined;
  const out = shape.shadows
    .filter((s) => s && typeof s === "object")
    .map((s) => clean({
      style: s.style || "drop-shadow",
      color: s.color && typeof s.color === "object" ? s.color.color : s.color,
      opacity: s.color && typeof s.color === "object" ? round2(num(s.color.opacity)) : undefined,
      offsetX: round2(num(s.offsetX)),
      offsetY: round2(num(s.offsetY)),
      blur: round2(num(s.blur)),
      spread: round2(num(s.spread)),
      hidden: s.hidden === true ? true : undefined,
    }));
  return out.length ? out : undefined;
}

function summarizeShape(shape, type, parentId, options = {}) {
  const { rich = false, childrenIds, zIndex, parentShape } = options;
  const fill = shape.fills && shape.fills[0] && shape.fills[0].fillColor;
  const stroke = shape.strokes && shape.strokes[0];
  const isText = type === "text";
  const layout = type === "board" ? layoutOf(shape, rich) : undefined;
  const x = int(shape.x);
  const y = int(shape.y);
  const width = int(shape.width);
  const height = int(shape.height);

  const base = {
    id: shape.id, type, name: shape.name, parentId,
    x, y, width, height,
    fill: isText ? undefined : fill,
    stroke: stroke && stroke.strokeColor,
    strokeWidth: stroke ? int(stroke.strokeWidth) : undefined,
    radius: type === "board" || type === "rect" ? int(shape.borderRadius) : undefined,
    opacity: typeof shape.opacity === "number" && shape.opacity !== 1 ? Math.round(shape.opacity * 100) / 100 : undefined,
    text: isText && typeof shape.characters === "string" ? shape.characters.slice(0, MAX_TEXT) : undefined,
    fontSize: isText ? int(num(shape.fontSize)) : undefined,
    // Mixed styles read back as the string "mixed" in Penpot 2.19: not a weight the AI can use.
    fontWeight: isText && shape.fontWeight && shape.fontWeight !== "mixed" ? String(shape.fontWeight) : undefined,
    textAlign: isText && TEXT_ALIGNS.includes(shape.align) ? shape.align : undefined,
    textColor: isText ? fill : undefined,
    layout: layout && Object.keys(layout).length ? layout : undefined,
  };

  if (!rich) return clean(base);

  const meta = readImageMeta(shape);
  const fills = normalizeFills(shape, meta);
  const hasImageFill = fills.some((f) => f.type === "image");
  const relativeX = num(shape.parentX) !== undefined
    ? int(num(shape.parentX))
    : (parentShape && x !== undefined && num(parentShape.x) !== undefined ? x - int(parentShape.x) : x);
  const relativeY = num(shape.parentY) !== undefined
    ? int(num(shape.parentY))
    : (parentShape && y !== undefined && num(parentShape.y) !== undefined ? y - int(parentShape.y) : y);

  const r1 = int(shape.borderRadiusTopLeft);
  const r2 = int(shape.borderRadiusTopRight);
  const r3 = int(shape.borderRadiusBottomRight);
  const r4 = int(shape.borderRadiusBottomLeft);
  const hasCornerRadii = [r1, r2, r3, r4].some((v) => v !== undefined);

  const constraints = (shape.horizontalConstraint || shape.verticalConstraint)
    ? clean({ horizontal: shape.horizontalConstraint, vertical: shape.verticalConstraint })
    : undefined;

  const resolvedCompId = componentIdOf(shape);
  let isCompInst = Boolean(resolvedCompId);
  let isCompRoot = false;
  try { if (typeof shape.isComponentInstance === "function") isCompInst = Boolean(shape.isComponentInstance()) || isCompInst; } catch {}
  try { if (typeof shape.isComponentRoot === "function") isCompRoot = Boolean(shape.isComponentRoot()); } catch {}
  const component = (resolvedCompId || isCompInst || isCompRoot)
    ? clean({
      componentId: resolvedCompId || undefined,
      componentFileId: shape.componentFile || undefined,
      isInstance: isCompInst || undefined,
      isRoot: isCompRoot || undefined,
    })
    : undefined;

  return clean({
    ...base,
    childrenIds: Array.isArray(childrenIds) && childrenIds.length ? childrenIds : undefined,
    zIndex: typeof zIndex === "number" ? zIndex : undefined,
    relativeX,
    relativeY,
    bounds: (x !== undefined && y !== undefined && width !== undefined && height !== undefined)
      ? { x, y, width, height, right: x + width, bottom: y + height }
      : undefined,
    rotation: num(shape.rotation) ? round2(num(shape.rotation)) : undefined,
    visible: shape.hidden === true ? false : true,
    locked: shape.blocked === true ? true : false,
    clipContent: type === "board" && typeof shape.clipContent === "boolean" ? shape.clipContent : undefined,
    fills: fills.length ? fills : undefined,
    hasImageFill: hasImageFill ? true : undefined,
    imageMeta: meta || undefined,
    strokes: normalizeStrokes(shape),
    shadows: normalizeShadows(shape),
    blur: shape.blur && typeof shape.blur === "object"
      ? clean({ type: shape.blur.type, value: round2(num(shape.blur.value)), hidden: shape.blur.hidden === true ? true : undefined })
      : undefined,
    cornerRadii: hasCornerRadii ? clean({ topLeft: r1, topRight: r2, bottomRight: r3, bottomLeft: r4 }) : undefined,
    fontFamily: isText && shape.fontFamily && shape.fontFamily !== "mixed" ? String(shape.fontFamily) : undefined,
    lineHeight: isText && shape.lineHeight && shape.lineHeight !== "mixed" ? round2(num(shape.lineHeight)) : undefined,
    letterSpacing: isText && shape.letterSpacing && shape.letterSpacing !== "mixed" ? round2(num(shape.letterSpacing)) : undefined,
    growType: isText && shape.growType ? String(shape.growType) : undefined,
    textTransform: isText && shape.textTransform && shape.textTransform !== "none" ? String(shape.textTransform) : undefined,
    textDecoration: isText && shape.textDecoration && shape.textDecoration !== "none" ? String(shape.textDecoration) : undefined,
    constraints,
    component,
  });
}

/** The page as the AI Chat model sees it: known shape types, integers, absolute coordinates, no preview group. */
export function summarizePage(penpot) {
  const all = penpot.currentPage.findShapes();
  const hidden = previewIds(all);
  const visible = all.filter((shape) => shape && shape.id !== ROOT_ID && !hidden.has(shape.id) && TYPE_FROM_PENPOT[shape.type]);
  const ids = new Set(visible.map((shape) => shape.id));
  return visible.slice(0, MAX_SHAPES).map((shape) => {
    const parentId = parentIdOf(shape);
    return summarizeShape(shape, TYPE_FROM_PENPOT[shape.type], ids.has(parentId) ? parentId : undefined, { rich: false });
  });
}

function collectRichShapes(penpot) {
  const all = penpot.currentPage.findShapes();
  const hidden = previewIds(all);
  const visible = all.filter((shape) => shape && shape.id !== ROOT_ID && !hidden.has(shape.id) && (RICH_TYPE_FROM_PENPOT[shape.type] || TYPE_FROM_PENPOT[shape.type]));
  const byId = new Map(visible.map((shape) => [shape.id, shape]));
  const childrenByParent = new Map();
  const zIndexById = new Map();

  for (const shape of visible) {
    const rawPid = parentIdOf(shape);
    const pid = rawPid && byId.has(rawPid) ? rawPid : ROOT_ID;
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    const list = childrenByParent.get(pid);
    zIndexById.set(shape.id, list.length);
    list.push(shape.id);
  }

  return {
    all,
    hidden,
    visible,
    byId,
    childrenByParent,
    zIndexById,
    summarize(shape, rich = true) {
      const rawPid = parentIdOf(shape);
      const pid = rawPid && byId.has(rawPid) ? rawPid : undefined;
      const type = RICH_TYPE_FROM_PENPOT[shape.type] || TYPE_FROM_PENPOT[shape.type] || shape.type;
      return summarizeShape(shape, type, pid, {
        rich,
        childrenIds: childrenByParent.get(shape.id),
        zIndex: zIndexById.get(shape.id),
        parentShape: pid ? byId.get(pid) : undefined,
      });
    },
  };
}

const GEOMETRY_KEYS = ["x", "y", "width", "height", "text", "fill"];

function changedSince(current, basis) {
  return GEOMETRY_KEYS.some((key) => current[key] !== basis[key]);
}

function setFill(shape, color) {
  if (String(color).toLowerCase() === "transparent") {
    shape.fills = [];
    return;
  }
  const old = (shape.fills && shape.fills[0]) || {};
  shape.fills = [{ ...old, fillColor: color, fillOpacity: old.fillOpacity ?? 1 }];
}

function setStroke(shape, color, width) {
  const old = (shape.strokes && shape.strokes[0]) || { strokeStyle: "solid", strokeAlignment: "inner", strokeOpacity: 1 };
  shape.strokes = [{ ...old, strokeColor: color ?? old.strokeColor ?? "#000000", strokeWidth: width ?? old.strokeWidth ?? 1 }];
}

function setLayout(board, layout) {
  const flex = board.flex || board.addFlexLayout();
  if (layout.direction) flex.dir = layout.direction;
  if (layout.gap !== undefined) { flex.rowGap = layout.gap; flex.columnGap = layout.gap; }
  if (layout.rowGap !== undefined) flex.rowGap = layout.rowGap;
  if (layout.columnGap !== undefined) flex.columnGap = layout.columnGap;
  if (layout.padding !== undefined) {
    flex.topPadding = layout.padding; flex.rightPadding = layout.padding;
    flex.bottomPadding = layout.padding; flex.leftPadding = layout.padding;
  }
  if (layout.paddingTop !== undefined) flex.topPadding = layout.paddingTop;
  if (layout.paddingRight !== undefined) flex.rightPadding = layout.paddingRight;
  if (layout.paddingBottom !== undefined) flex.bottomPadding = layout.paddingBottom;
  if (layout.paddingLeft !== undefined) flex.leftPadding = layout.paddingLeft;
  if (layout.alignItems) flex.alignItems = layout.alignItems;
  if (layout.justifyContent) flex.justifyContent = layout.justifyContent;
  if (layout.wrap) flex.wrap = layout.wrap;
}

function setGridLayout(board, grid) {
  if (!grid || typeof grid !== "object") return;
  if (!board.grid && typeof board.addGridLayout !== "function") {
    throw new Error("This Penpot runtime does not support board.addGridLayout()");
  }
  const g = board.grid || board.addGridLayout();
  if (grid.rowGap !== undefined) g.rowGap = grid.rowGap;
  if (grid.columnGap !== undefined) g.columnGap = grid.columnGap;
  if (Number.isInteger(grid.rows) && typeof g.addRow === "function") {
    const existing = Array.isArray(g.rows) ? g.rows.length : 0;
    for (let i = existing; i < grid.rows; i += 1) g.addRow("flex", 1);
  }
  if (Number.isInteger(grid.columns) && typeof g.addColumn === "function") {
    const existing = Array.isArray(g.columns) ? g.columns.length : 0;
    for (let i = existing; i < grid.columns; i += 1) g.addColumn("flex", 1);
  }
}

function setFillsArray(shape, fills) {
  const normalized = [];
  for (const f of fills) {
    if (!f || typeof f !== "object") continue;
    if (f.type === "gradient") {
      normalized.push({
        fillOpacity: f.opacity ?? 1,
        fillColorGradient: {
          type: f.gradientType || "linear",
          startX: f.startX ?? 0,
          startY: f.startY ?? 0,
          endX: f.endX ?? 1,
          endY: f.endY ?? 1,
          width: f.width ?? 1,
          stops: Array.isArray(f.stops) ? f.stops.map((s) => ({ color: s.color || "#000000", opacity: s.opacity ?? 1, offset: s.offset ?? 0 })) : [],
        },
      });
    } else if (typeof f.color === "string" && f.color.toLowerCase() !== "transparent") {
      normalized.push({ fillColor: f.color, fillOpacity: f.opacity ?? 1 });
    }
  }
  shape.fills = normalized;
}

function setShadowsArray(shape, shadows) {
  shape.shadows = shadows
    .filter((s) => s && typeof s === "object")
    .map((s) => ({
      style: s.style === "inner-shadow" ? "inner-shadow" : "drop-shadow",
      color: { color: s.color || "#000000", opacity: s.opacity ?? 0.2 },
      offsetX: s.offsetX ?? 0,
      offsetY: s.offsetY ?? 4,
      blur: s.blur ?? 8,
      spread: s.spread ?? 0,
      hidden: Boolean(s.hidden),
    }));
}

/** Style fields shared by create and update. `isText` shapes take their colour from textColor. */
function applyStyle(shape, entry, isText) {
  if (isText) {
    if (entry.text !== undefined) shape.characters = entry.text;
    if (entry.fontFamily !== undefined) shape.fontFamily = String(entry.fontFamily);
    if (entry.fontSize !== undefined) shape.fontSize = String(entry.fontSize);
    if (entry.fontWeight !== undefined) shape.fontWeight = String(entry.fontWeight);
    if (entry.lineHeight !== undefined) shape.lineHeight = String(entry.lineHeight);
    if (entry.letterSpacing !== undefined) shape.letterSpacing = String(entry.letterSpacing);
    if (entry.textAlign !== undefined) shape.align = entry.textAlign;
    if (entry.textTransform !== undefined) shape.textTransform = entry.textTransform;
    if (entry.textDecoration !== undefined) shape.textDecoration = entry.textDecoration;
    if (entry.growType !== undefined) shape.growType = entry.growType;
    if (entry.textColor !== undefined) setFill(shape, entry.textColor);
    if (Array.isArray(entry.textRuns) && typeof shape.getRange === "function") {
      for (const run of entry.textRuns) {
        if (!run || !Number.isInteger(run.start) || !Number.isInteger(run.end) || run.end <= run.start) continue;
        try {
          const range = shape.getRange(run.start, run.end);
          if (!range) continue;
          if (run.fontFamily !== undefined) range.fontFamily = String(run.fontFamily);
          if (run.fontSize !== undefined) range.fontSize = String(run.fontSize);
          if (run.fontWeight !== undefined) range.fontWeight = String(run.fontWeight);
          if (run.textColor !== undefined) range.fills = [{ fillColor: run.textColor, fillOpacity: 1 }];
          if (run.textDecoration !== undefined) range.textDecoration = run.textDecoration;
        } catch {}
      }
    }
  } else if (Array.isArray(entry.fills)) {
    setFillsArray(shape, entry.fills);
  } else if (entry.fill !== undefined) {
    setFill(shape, entry.fill);
  }
  if (entry.stroke !== undefined || entry.strokeWidth !== undefined) setStroke(shape, entry.stroke, entry.strokeWidth);
  if (Array.isArray(entry.shadows)) setShadowsArray(shape, entry.shadows);
  if (entry.blur && typeof entry.blur === "object") {
    shape.blur = { type: entry.blur.type || "layer-blur", value: Number(entry.blur.value) || 0, hidden: Boolean(entry.blur.hidden) };
  }
  if (entry.radius !== undefined) shape.borderRadius = entry.radius;
  if (entry.cornerRadii && typeof entry.cornerRadii === "object") {
    const c = entry.cornerRadii;
    if (c.topLeft !== undefined) shape.borderRadiusTopLeft = c.topLeft;
    if (c.topRight !== undefined) shape.borderRadiusTopRight = c.topRight;
    if (c.bottomRight !== undefined) shape.borderRadiusBottomRight = c.bottomRight;
    if (c.bottomLeft !== undefined) shape.borderRadiusBottomLeft = c.bottomLeft;
  }
  if (entry.opacity !== undefined) shape.opacity = entry.opacity;
  if (entry.name !== undefined) shape.name = entry.name;
  if (entry.rotation !== undefined) shape.rotation = entry.rotation;
  if (typeof entry.visible === "boolean") shape.hidden = !entry.visible;
  if (typeof entry.locked === "boolean") shape.blocked = entry.locked;
  if (typeof entry.clipContent === "boolean" && shape.type === "board") shape.clipContent = entry.clipContent;
  if (entry.constraints && typeof entry.constraints === "object") {
    if (entry.constraints.horizontal) shape.horizontalConstraint = entry.constraints.horizontal;
    if (entry.constraints.vertical) shape.verticalConstraint = entry.constraints.vertical;
  }
  if (entry.layout !== undefined && shape.type === "board") setLayout(shape, entry.layout);
  if (entry.grid !== undefined && shape.type === "board") setGridLayout(shape, entry.grid);
}

function place(penpot, shape, parent, x, y) {
  if (parent) {
    parent.appendChild(shape);
    if (!parent.flex && typeof shape.bringToFront === "function") shape.bringToFront();
  } else if (shape.parent && shape.parent.id !== ROOT_ID && penpot.root) {
    penpot.root.appendChild(shape);
  }
  if (x !== undefined) shape.x = x;
  if (y !== undefined) shape.y = y;
}

/** Parents before children, by parentId among the new shapes; anything left over (cycles) goes last. */
function orderAdds(adds) {
  const ids = new Set(adds.map((entry) => entry.id));
  const done = new Set();
  const ordered = [];
  let pending = adds;
  while (pending.length) {
    const ready = pending.filter((entry) => !ids.has(entry.parentId) || done.has(entry.parentId));
    const batch = ready.length ? ready : pending;
    for (const entry of batch) { ordered.push(entry); done.add(entry.id); }
    pending = pending.filter((entry) => !batch.includes(entry));
  }
  return sortFlexSiblings(ordered);
}

function sortFlexSiblings(ordered) {
  const byId = new Map(ordered.map((entry) => [entry.id, entry]));
  const groups = new Map();
  ordered.forEach((entry, index) => {
    const dir = byId.has(entry.parentId) && byId.get(entry.parentId).layout && byId.get(entry.parentId).layout.direction;
    if (dir !== "row" && dir !== "column" && dir !== "row-reverse" && dir !== "column-reverse") return;
    if (!groups.has(entry.parentId)) groups.set(entry.parentId, { dir, slots: [], entries: [] });
    const group = groups.get(entry.parentId);
    group.slots.push(index);
    group.entries.push(entry);
  });
  const result = [...ordered];
  for (const { dir, slots, entries } of groups.values()) {
    const axis = dir.startsWith("column") ? "y" : "x";
    const sign = dir.endsWith("reverse") ? -1 : 1;
    const sorted = entries
      .map((entry, i) => ({ entry, i }))
      .sort((a, b) => sign * ((a.entry[axis] ?? 0) - (b.entry[axis] ?? 0)) || a.i - b.i);
    slots.forEach((slot, i) => { result[slot] = sorted[i].entry; });
  }
  return result;
}

const CREATE = { board: "createBoard", rect: "createRectangle", ellipse: "createEllipse", image: "createRectangle" };

const imageMissing = (imageId) => new Error(`The picture for image ${JSON.stringify(String(imageId))} did not reach Penpot: attach it again`);

function attachImageMeta(shape, entry, mediaEntry, imageMeta) {
  if (!shape || typeof shape.setPluginData !== "function") return;
  const info = (imageMeta && imageMeta[entry.imageId]) || {};
  const meta = clean({
    imageId: entry.imageId,
    sourceUrl: info.sourceUrl || undefined,
    fit: entry.fit || "cover",
    naturalWidth: int(info.width ?? (mediaEntry && mediaEntry.width)),
    naturalHeight: int(info.height ?? (mediaEntry && mediaEntry.height)),
    mime: info.mime || (mediaEntry && mediaEntry.mtype) || undefined,
  });
  try { shape.setPluginData(IMAGE_META_KEY, JSON.stringify(meta)); } catch {}
}

function buildPolygonPath(x, y, width, height, sides = 6, points = null) {
  if (Array.isArray(points) && points.length >= 3) {
    return `${points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ")} Z`;
  }
  const n = Math.min(64, Math.max(3, Number(sides) || 6));
  const cx = x + width / 2;
  const cy = y + height / 2;
  const rx = width / 2;
  const ry = height / 2;
  const cmds = [];
  for (let i = 0; i < n; i += 1) {
    const angle = (Math.PI * 2 * i) / n - Math.PI / 2;
    const px = Math.round((cx + rx * Math.cos(angle)) * 100) / 100;
    const py = Math.round((cy + ry * Math.sin(angle)) * 100) / 100;
    cmds.push(`${i === 0 ? "M" : "L"}${px} ${py}`);
  }
  return `${cmds.join(" ")} Z`;
}

function buildLineOrArrowPath(entry, withArrow = false) {
  const x1 = entry.x;
  const y1 = entry.y;
  const x2 = entry.x2 !== undefined ? entry.x2 : entry.x + entry.width;
  const y2 = entry.y2 !== undefined ? entry.y2 : entry.y + entry.height;
  let d = `M${x1} ${y1} L${x2} ${y2}`;
  if (withArrow) {
    const head = entry.arrowHeadSize || 10;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const a1 = angle - Math.PI / 6;
    const a2 = angle + Math.PI / 6;
    const hx1 = Math.round((x2 - head * Math.cos(a1)) * 100) / 100;
    const hy1 = Math.round((y2 - head * Math.sin(a1)) * 100) / 100;
    const hx2 = Math.round((x2 - head * Math.cos(a2)) * 100) / 100;
    const hy2 = Math.round((y2 - head * Math.sin(a2)) * 100) / 100;
    d += ` M${hx1} ${hy1} L${x2} ${y2} L${hx2} ${hy2}`;
  }
  return d;
}

function createShape(penpot, entry, parent, track, media, imageMeta) {
  if (entry.type === "svg") {
    if (!entry.svg || typeof penpot.createShapeFromSvg !== "function") {
      throw new Error("This Penpot runtime does not support penpot.createShapeFromSvg() or svg markup is missing");
    }
    const svgShape = penpot.createShapeFromSvg(entry.svg);
    if (!svgShape) throw new Error(`Penpot could not parse SVG for "${entry.id}"`);
    if (track) track.push(svgShape);
    if (typeof svgShape.resize === "function") svgShape.resize(entry.width, entry.height);
    place(penpot, svgShape, parent, entry.x, entry.y);
    applyStyle(svgShape, entry, false);
    return svgShape;
  }

  if (entry.type === "path" || entry.type === "line" || entry.type === "arrow" || entry.type === "polygon") {
    if (typeof penpot.createPath !== "function") {
      throw new Error(`This Penpot runtime does not support penpot.createPath() for "${entry.type}"`);
    }
    const pathShape = penpot.createPath();
    if (!pathShape) return null;
    if (track) track.push(pathShape);
    const d = entry.type === "path"
      ? (entry.pathData || `M${entry.x} ${entry.y} L${entry.x + entry.width} ${entry.y + entry.height}`)
      : entry.type === "polygon"
        ? buildPolygonPath(entry.x, entry.y, entry.width, entry.height, entry.sides, entry.points)
        : buildLineOrArrowPath(entry, entry.type === "arrow");
    pathShape.content = d;
    if (typeof pathShape.resize === "function" && entry.width > 0 && entry.height > 0) {
      pathShape.resize(entry.width, entry.height);
    }
    place(penpot, pathShape, parent, entry.x, entry.y);
    const styled = (entry.type === "line" || entry.type === "arrow") && entry.stroke === undefined
      ? { ...entry, stroke: entry.fill || "#111827", strokeWidth: entry.strokeWidth ?? 2, fill: "transparent" }
      : entry;
    applyStyle(pathShape, styled, false);
    return pathShape;
  }

  if (entry.type === "image") {
    const mediaEntry = media && media[entry.imageId];
    if (!mediaEntry) throw imageMissing(entry.imageId);
    // SVG asset placed as native vector shape when supported by Penpot runtime.
    if (mediaEntry._svg) {
      if (typeof penpot.createShapeFromSvg !== "function") {
        throw new Error("This Penpot runtime does not support penpot.createShapeFromSvg() for SVG vector assets");
      }
      const svgShape = penpot.createShapeFromSvg(mediaEntry._svg);
      if (!svgShape) throw new Error(`Penpot could not parse SVG asset "${entry.imageId}"`);
      if (track) track.push(svgShape);
      if (typeof svgShape.resize === "function") svgShape.resize(entry.width, entry.height);
      place(penpot, svgShape, parent, entry.x, entry.y);
      if (entry.name !== undefined) svgShape.name = entry.name;
      if (entry.opacity !== undefined) svgShape.opacity = entry.opacity;
      attachImageMeta(svgShape, entry, mediaEntry, imageMeta);
      return svgShape;
    }
  }

  const create = entry.type === "text" ? () => penpot.createText(entry.text) : penpot[CREATE[entry.type]] && (() => penpot[CREATE[entry.type]]());
  const shape = create && create();
  if (!shape) return null;
  if (track) track.push(shape);
  shape.resize(entry.width, entry.height);
  if (entry.type === "text") shape.growType = "fixed";
  place(penpot, shape, parent, entry.x, entry.y);
  applyStyle(shape, entry, entry.type === "text");
  if (entry.type === "image") {
    const mediaEntry = media[entry.imageId];
    shape.fills = [{ fillOpacity: entry.opacity ?? 1, fillImage: mediaEntry }];
    attachImageMeta(shape, entry, mediaEntry, imageMeta);
  }
  return shape;
}

const DROPPED_WRITES = "Penpot ignored the changes (the AI plugin has no write access yet): reload the design and try again";

function writesWork(shape) {
  const original = shape.name;
  const probe = `${original || ""}\u200b`;
  shape.name = probe;
  const works = shape.name === probe;
  if (works) shape.name = original;
  return works;
}

/** Synchronous applyChanges kept intact for AI Chat preview/apply and unit tests. */
export function applyChanges(penpot, changes, basis, media, imageMeta) {
  const created = {};
  const skipped = [];
  const unmoved = [];
  const basisById = new Map((basis || []).map((item) => [item.id, item]));
  const block = penpot.history.undoBlockBegin();
  try {
    const hidden = previewIds(penpot.currentPage.findShapes());
    const live = (id) => {
      const shape = penpot.currentPage.getShapeById ? penpot.currentPage.getShapeById(id) : penpot.getShapeById(id);
      return shape && !hidden.has(shape.id) ? shape : null;
    };
    const parentFor = (parentId) => (parentId ? (created[parentId] ? live(created[parentId]) : live(parentId)) : null);
    const stale = new Set();
    const targets = new Map();
    for (const id of [...(changes.update || []).map((entry) => entry.id), ...(changes.delete || [])]) {
      if (targets.has(id) || stale.has(id)) continue;
      const shape = live(id);
      const before = basisById.get(id);
      const type = shape && TYPE_FROM_PENPOT[shape.type];
      if (!shape || !before || !type || changedSince(summarizeShape(shape, type, undefined), before)) {
        stale.add(id);
        skipped.push(id);
      } else targets.set(id, shape);
    }
    const target = (id) => targets.get(id) || null;
    const firstTarget = targets.values().next().value;
    if (firstTarget && !writesWork(firstTarget)) throw new Error(DROPPED_WRITES);

    const made = [];
    let checked = !!firstTarget;
    for (const entry of orderAdds(changes.add || [])) {
      const shape = createShape(penpot, entry, parentFor(entry.parentId), made, media, imageMeta);
      if (shape) created[entry.id] = shape.id;
      if (shape && !checked) {
        checked = true;
        if (!writesWork(shape)) {
          for (const item of made.reverse()) { try { item.remove(); } catch {} }
          throw new Error(DROPPED_WRITES);
        }
      }
    }

    for (const entry of changes.update || []) {
      const shape = target(entry.id);
      if (!shape) continue;
      const x = entry.x ?? shape.x;
      const y = entry.y ?? shape.y;
      if (entry.width !== undefined || entry.height !== undefined) shape.resize(entry.width ?? shape.width, entry.height ?? shape.height);
      if (entry.parentId !== undefined) {
        const parent = parentFor(entry.parentId);
        place(penpot, shape, parent, x, y);
        if (!parent) {
          const now = live(shape.id);
          if (now && parentIdOf(now) !== undefined) unmoved.push(shape.id);
        }
      } else {
        if (entry.x !== undefined) shape.x = entry.x;
        if (entry.y !== undefined) shape.y = entry.y;
      }
      applyStyle(shape, entry, shape.type === "text");
    }

    for (const id of changes.delete || []) {
      const shape = target(id);
      if (shape) shape.remove();
    }
  } finally {
    penpot.history.undoBlockFinish(block);
  }
  return { created, skipped, unmoved };
}

/**
 * Chunked async apply for MCP operations: executes in batches of `batchSize` with event-loop yields,
 * progress reporting, cancellation + optional rollback, and resume via `resumeTempIdMap`.
 */
export async function applyChangesAsync(penpot, changes, basis, media, options = {}) {
  const {
    batchSize: rawBatchSize = 25,
    operationId = null,
    requestId = null,
    onProgress = null,
    isCancelled = () => false,
    shouldRollbackOnCancel = () => true,
    rollbackOnError = false,
    resumeTempIdMap = {},
    imageMeta = {},
    yieldFn = defaultYield,
  } = options;

  const batchSize = Math.min(100, Math.max(1, Number(rawBatchSize) || 25));
  const orderedAdds = orderAdds(changes.add || []);
  const updates = Array.isArray(changes.update) ? changes.update : [];
  const deletes = Array.isArray(changes.delete) ? changes.delete : [];
  const totalActions = orderedAdds.length + updates.length + deletes.length;

  const created = { ...(resumeTempIdMap && typeof resumeTempIdMap === "object" ? resumeTempIdMap : {}) };
  const newlyCreatedMap = {};
  const madeShapes = [];
  const succeeded = [];
  const failed = [];
  const skipped = [];
  const unmoved = [];
  const basisById = new Map((basis || []).map((item) => [item.id, item]));

  let completedActions = 0;
  let cancelled = false;
  let rolledBack = false;

  const emit = (phase, tempIdMapChunk) => {
    if (typeof onProgress !== "function") return;
    const progress = totalActions > 0 ? Math.min(100, Math.round((completedActions / totalActions) * 10000) / 100) : 100;
    onProgress({
      requestId,
      operationId,
      completedActions,
      totalActions,
      progress,
      phase,
      ...(tempIdMapChunk && Object.keys(tempIdMapChunk).length ? { tempIdMap: tempIdMapChunk } : {}),
    });
  };

  const rollbackCreated = () => {
    for (const item of [...madeShapes].reverse()) {
      try { item.remove(); } catch {}
    }
    for (const k of Object.keys(newlyCreatedMap)) delete created[k];
    rolledBack = true;
  };

  const block = penpot.history.undoBlockBegin();
  try {
    const hidden = previewIds(penpot.currentPage.findShapes());
    const live = (id) => {
      const shape = penpot.currentPage.getShapeById ? penpot.currentPage.getShapeById(id) : penpot.getShapeById(id);
      return shape && !hidden.has(shape.id) ? shape : null;
    };
    const parentFor = (parentId) => (parentId ? (created[parentId] ? live(created[parentId]) : live(parentId)) : null);

    const stale = new Set();
    const targets = new Map();
    for (const id of [...updates.map((entry) => entry.id), ...deletes]) {
      if (targets.has(id) || stale.has(id)) continue;
      const shape = live(id);
      const before = basisById.get(id);
      const type = shape && TYPE_FROM_PENPOT[shape.type];
      if (!shape || !before || !type || changedSince(summarizeShape(shape, type, undefined), before)) {
        stale.add(id);
        skipped.push(id);
      } else {
        targets.set(id, shape);
      }
    }
    const target = (id) => targets.get(id) || null;
    const firstTarget = targets.values().next().value;
    if (firstTarget && !writesWork(firstTarget)) throw new Error(DROPPED_WRITES);

    let checked = !!firstTarget;
    let sinceYield = 0;
    let chunkMap = {};

    const maybeYield = async (phase) => {
      sinceYield += 1;
      if (sinceYield >= batchSize) {
        sinceYield = 0;
        const delta = chunkMap;
        chunkMap = {};
        emit(phase, delta);
        await yieldFn();
      }
    };

    // 1. Adds (in parent-before-child topological order)
    for (const entry of orderedAdds) {
      if (isCancelled()) {
        cancelled = true;
        break;
      }
      // Resume support: skip tempIds already created on a prior partial run.
      if (resumeTempIdMap && resumeTempIdMap[entry.id] && live(resumeTempIdMap[entry.id])) {
        completedActions += 1;
        succeeded.push({ action: "add", tempId: entry.id, shapeId: resumeTempIdMap[entry.id], resumed: true });
        await maybeYield("creating");
        continue;
      }
      try {
        const shape = createShape(penpot, entry, parentFor(entry.parentId), madeShapes, media, imageMeta);
        if (shape) {
          if (!checked) {
            checked = true;
            if (!writesWork(shape)) {
              rollbackCreated();
              throw new Error(DROPPED_WRITES);
            }
          }
          created[entry.id] = shape.id;
          newlyCreatedMap[entry.id] = shape.id;
          chunkMap[entry.id] = shape.id;
          succeeded.push({ action: "add", tempId: entry.id, shapeId: shape.id });
        } else {
          failed.push({ action: "add", id: entry.id, error: `Unsupported shape type "${entry.type}"` });
        }
      } catch (error) {
        if (error && error.message === DROPPED_WRITES) throw error;
        failed.push({ action: "add", id: entry.id, error: error && error.message ? error.message : String(error) });
        if (rollbackOnError) {
          rollbackCreated();
          throw error;
        }
      }
      completedActions += 1;
      await maybeYield("creating");
    }

    // 2. Updates
    if (!cancelled) {
      for (const entry of updates) {
        if (isCancelled()) {
          cancelled = true;
          break;
        }
        const shape = target(entry.id);
        if (!shape) {
          completedActions += 1;
          continue;
        }
        try {
          const x = entry.x ?? shape.x;
          const y = entry.y ?? shape.y;
          if (entry.width !== undefined || entry.height !== undefined) shape.resize(entry.width ?? shape.width, entry.height ?? shape.height);
          if (entry.parentId !== undefined) {
            const parent = parentFor(entry.parentId);
            place(penpot, shape, parent, x, y);
            if (!parent) {
              const now = live(shape.id);
              if (now && parentIdOf(now) !== undefined) unmoved.push(shape.id);
            }
          } else {
            if (entry.x !== undefined) shape.x = entry.x;
            if (entry.y !== undefined) shape.y = entry.y;
          }
          applyStyle(shape, entry, shape.type === "text");
          succeeded.push({ action: "update", shapeId: entry.id });
        } catch (error) {
          failed.push({ action: "update", id: entry.id, error: error && error.message ? error.message : String(error) });
          if (rollbackOnError) {
            rollbackCreated();
            throw error;
          }
        }
        completedActions += 1;
        await maybeYield("updating");
      }
    }

    // 3. Deletes
    if (!cancelled) {
      for (const id of deletes) {
        if (isCancelled()) {
          cancelled = true;
          break;
        }
        const shape = target(id);
        if (shape) {
          try {
            shape.remove();
            succeeded.push({ action: "delete", shapeId: id });
          } catch (error) {
            failed.push({ action: "delete", id, error: error && error.message ? error.message : String(error) });
          }
        }
        completedActions += 1;
        await maybeYield("deleting");
      }
    }

    if (cancelled && shouldRollbackOnCancel()) {
      rollbackCreated();
    }

    if (Object.keys(chunkMap).length) {
      emit(cancelled ? "cancelled" : "finishing", chunkMap);
    }
  } finally {
    penpot.history.undoBlockFinish(block);
  }

  return {
    created,
    succeeded,
    failed,
    skipped,
    unmoved,
    cancelled,
    rolledBack,
    totalActions,
    completedActions,
  };
}

export const PREVIEW_KEY = "html-hub:preview";
const DELETE_COLOR = "#e03131";

const findShape = (penpot, id) =>
  (penpot.currentPage.getShapeById ? penpot.currentPage.getShapeById(id) : penpot.getShapeById(id)) || null;

const isPreviewGroup = (shape) => !!shape && shape.type === "group" && shape.name === PREVIEW_NAME;

export function buildPreview(penpot, changes, messageId, media) {
  const created = [];
  const existing = new Set(penpot.currentPage.findShapes().map((shape) => shape.id));
  try {
    return buildPreviewInto(penpot, changes, messageId, created, media);
  } catch (error) {
    const leftovers = penpot.currentPage.findShapes().filter((shape) => !existing.has(shape.id));
    for (const shape of [...created.reverse(), ...leftovers]) {
      try { shape.remove(); } catch {}
    }
    throw error;
  }
}

function buildPreviewInto(penpot, changes, messageId, created, media) {
  const hidden = previewIds(penpot.currentPage.findShapes());
  const probe = penpot.currentPage.findShapes().find((shape) => !hidden.has(shape.id));
  if (probe && !writesWork(probe)) throw new Error(DROPPED_WRITES);
  let checked = !!probe;
  const members = [];
  const made = new Map();
  const addIds = new Set((changes.add || []).map((entry) => entry.id));
  for (const entry of orderAdds(changes.add || [])) {
    const inside = addIds.has(entry.parentId) ? made.get(entry.parentId) : null;
    const shape = createShape(penpot, { ...entry, parentId: undefined }, inside || null, created, media);
    if (!shape) continue;
    if (!checked) {
      checked = true;
      if (!writesWork(shape)) throw new Error(DROPPED_WRITES);
    }
    made.set(entry.id, shape);
    if (!inside) members.push(shape);
  }
  for (const entry of changes.update || []) {
    const original = findShape(penpot, entry.id);
    const type = original && !hidden.has(original.id) && TYPE_FROM_PENPOT[original.type];
    if (!type || type === "group") continue;
    const merged = { ...summarizeShape(original, type, undefined), ...entry, parentId: undefined, opacity: 0.5 };
    const copy = createShape(penpot, merged, null, created);
    if (copy) members.push(copy);
  }
  for (const id of changes.delete || []) {
    const original = findShape(penpot, id);
    if (!original || hidden.has(original.id) || !TYPE_FROM_PENPOT[original.type]) continue;
    const outline = penpot.createRectangle();
    created.push(outline);
    outline.resize(original.width, original.height);
    outline.x = original.x;
    outline.y = original.y;
    outline.fills = [];
    outline.strokes = [{ strokeColor: DELETE_COLOR, strokeWidth: 2, strokeOpacity: 1, strokeStyle: "solid", strokeAlignment: "outer" }];
    outline.name = `Deleted: ${original.name}`;
    members.push(outline);
  }
  if (!members.length) throw new Error("Nothing to preview");
  const group = penpot.group(members);
  created.push(group);
  group.name = PREVIEW_NAME;
  group.setPluginData(PREVIEW_KEY, String(messageId));
  group.blocked = true;
  return group.id;
}

export function removePreview(penpot, groupId) {
  const group = findShape(penpot, groupId);
  if (isPreviewGroup(group)) group.remove();
}

export function cleanupPreviews(penpot, keep) {
  const open = new Set(keep || []);
  const removed = [];
  const kept = [];
  for (const shape of penpot.currentPage.findShapes()) {
    if (!isPreviewGroup(shape)) continue;
    const messageId = shape.getPluginData(PREVIEW_KEY);
    if (open.has(messageId)) {
      kept.push(messageId);
      continue;
    }
    shape.remove();
    removed.push(messageId);
  }
  return { removed, kept };
}

export const APPLIED_KEY = "html-hub:applied";
const APPLIED_MAX = 50;

function appliedOnPage(penpot) {
  try {
    const value = penpot.currentPage.getPluginData ? JSON.parse(penpot.currentPage.getPluginData(APPLIED_KEY) || "[]") : [];
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function rememberApplied(penpot, state, groupId) {
  if (!state.applied) state.applied = new Set();
  state.applied.add(groupId);
  try {
    if (penpot.currentPage.setPluginData) {
      const ids = [...appliedOnPage(penpot).filter((id) => id !== groupId), groupId].slice(-APPLIED_MAX);
      penpot.currentPage.setPluginData(APPLIED_KEY, JSON.stringify(ids));
    }
  } catch {}
}

function applyPreview(penpot, message, state) {
  const groupId = message.groupId;
  if ((state.applied && state.applied.has(groupId)) || appliedOnPage(penpot).includes(groupId)) return { alreadyApplied: true };
  if (!isPreviewGroup(findShape(penpot, groupId))) throw new Error("The preview is no longer on the page: discard it and ask again");
  removePreview(penpot, groupId);
  rememberApplied(penpot, state, groupId);
  return applyChanges(penpot, message.changes || {}, state.summary, state.media);
}

export const REQUEST_TYPES = [
  "summary-request", "preview", "apply", "discard", "cleanup",
  "mcp-ping", "mcp-context", "mcp-selection", "mcp-export-png", "mcp-export-batch",
  "mcp-apply", "mcp-switch-page", "mcp-shape", "mcp-shape-tree", "mcp-search",
  "mcp-context-diff", "mcp-canvas-bounds", "mcp-assets-used",
  "mcp-create-frame", "mcp-auto-layout", "mcp-group", "mcp-ungroup",
  "mcp-duplicate", "mcp-reorder", "mcp-align", "mcp-distribute",
  "mcp-resize-to-fit", "mcp-set-interaction",
  "mcp-components-list", "mcp-component-get", "mcp-component-create",
  "mcp-component-instantiate", "mcp-component-variant",
  "mcp-tokens-read", "mcp-tokens-sync",
];
export const MAX_EXPORT_PNG_BYTES = 4 * 1024 * 1024;

export function handleMessage(penpot, message, state, fileId, instanceId, hooks = {}) {
  if (!message || typeof message !== "object" || message.fileId !== fileId || !REQUEST_TYPES.includes(message.type)) return null;
  if (!instanceId || message.to !== instanceId) return null;
  const requestId = message.requestId;
  const failed = (error) => (requestId ? { type: "result", requestId, ok: false, error: error && error.message ? error.message : String(error) } : null);
  const succeed = (data) => (requestId ? { type: "result", requestId, ok: true, data } : null);
  const run = () => {
    try {
      const data = handleRequest(penpot, message, state, hooks);
      if (data && typeof data.then === "function") return data.then(succeed, failed);
      return succeed(data);
    } catch (error) {
      return failed(error);
    }
  };
  const needed = message.type === "preview" || message.type === "apply" || message.type === "mcp-apply" ? imageIdsIn(message.changes) : [];
  state.media = state.media || {};
  const missing = needed.filter((imageId) => !state.media[imageId]);
  if (!missing.length) return run();
  return prepareMedia(penpot, missing, message.media, state.media).then(run, failed);
}

function imageIdsIn(changes) {
  const adds = changes && Array.isArray(changes.add) ? changes.add : [];
  return [...new Set(adds.filter((entry) => entry && entry.type === "image").map((entry) => entry.imageId))];
}

async function prepareMedia(penpot, imageIds, sent, media) {
  for (const imageId of imageIds) {
    const picture = sent && sent[imageId];
    if (!picture) throw imageMissing(imageId);
    if (picture.mime === "image/svg+xml" && typeof picture.svg === "string") {
      media[imageId] = { _svg: picture.svg, mtype: "image/svg+xml", name: picture.name || String(imageId), width: picture.width, height: picture.height };
      continue;
    }
    if (typeof picture.data !== "string" || typeof penpot.uploadMediaData !== "function") throw imageMissing(imageId);
    media[imageId] = await penpot.uploadMediaData(picture.name || String(imageId), decodeBase64(picture.data), picture.mime || "image/png");
  }
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function decodeBase64(text) {
  const cleanText = text.replace(/[^A-Za-z0-9+/]/g, "");
  const bytes = new Uint8Array(Math.floor((cleanText.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of cleanText) {
    value = (value << 6) | BASE64.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (value >> bits) & 0xff;
    }
  }
  return bytes.subarray(0, index);
}

/** Fast chunked Bytes -> Base64 without btoa (avoids O(n^2) string concatenation in QuickJS). */
export function encodeBase64(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const CHUNK_TRIPLES = 16384; // 48 KB per chunk
  const parts = [];
  for (let offset = 0; offset < input.length; offset += CHUNK_TRIPLES * 3) {
    const end = Math.min(input.length, offset + CHUNK_TRIPLES * 3);
    const chars = [];
    for (let i = offset; i < end; i += 3) {
      const a = input[i];
      const b = i + 1 < input.length ? input[i + 1] : 0;
      const c = i + 2 < input.length ? input[i + 2] : 0;
      const triple = (a << 16) | (b << 8) | c;
      chars.push(
        BASE64[(triple >> 18) & 63],
        BASE64[(triple >> 12) & 63],
        i + 1 < input.length ? BASE64[(triple >> 6) & 63] : "=",
        i + 2 < input.length ? BASE64[triple & 63] : "=",
      );
    }
    parts.push(chars.join(""));
  }
  return parts.join("");
}

function activePageInfo(penpot) {
  const page = penpot.currentPage;
  return page ? { id: page.id, name: page.name || "" } : null;
}

function listPages(penpot) {
  const pages = penpot.currentFile && Array.isArray(penpot.currentFile.pages) ? penpot.currentFile.pages : [];
  if (!pages.length && penpot.currentPage) return [activePageInfo(penpot)];
  return pages.map((page) => ({ id: page.id, name: page.name || "" }));
}

function ensureTargetPage(penpot, pageId) {
  if (!pageId || typeof pageId !== "string") return;
  if (penpot.currentPage && penpot.currentPage.id === pageId) return;
  const pages = penpot.currentFile && Array.isArray(penpot.currentFile.pages) ? penpot.currentFile.pages : [];
  const page = pages.find((item) => item && item.id === pageId);
  if (!page) throw new Error(`Page "${pageId}" was not found in this file`);
  if (typeof penpot.openPage !== "function") throw new Error("This Penpot runtime does not support penpot.openPage()");
  penpot.openPage(page);
}

/** Tracks monotonic revision & snapshot per page for `get_context_diff`. */
function recordRevision(penpot, state, shapes, forceBump = false) {
  const pageId = (penpot.currentPage && penpot.currentPage.id) || "__default";
  state.revisionsByPage = state.revisionsByPage || {};
  if (!state.revisionsByPage[pageId]) {
    state.revisionsByPage[pageId] = { current: 0, snapshots: new Map(), lastSignature: "" };
  }
  const bucket = state.revisionsByPage[pageId];
  const signature = JSON.stringify(shapes.map((s) => [s.id, s.x, s.y, s.width, s.height, s.name, s.fill, s.text, s.parentId, s.visible, s.locked, s.fills?.length || 0]));
  if (forceBump || bucket.current === 0 || signature !== bucket.lastSignature) {
    bucket.current += 1;
    bucket.lastSignature = signature;
    const byId = new Map(shapes.map((s) => [s.id, s]));
    bucket.snapshots.set(bucket.current, byId);
    while (bucket.snapshots.size > MAX_REVISIONS_PER_PAGE) {
      const oldest = bucket.snapshots.keys().next().value;
      bucket.snapshots.delete(oldest);
    }
  }
  return bucket.current;
}

function collectSubtreeIds(rootId, childrenByParent, maxDepth = Infinity) {
  const included = new Set();
  const queue = [{ id: rootId, depth: 0 }];
  while (queue.length) {
    const { id, depth } = queue.shift();
    if (included.has(id)) continue;
    included.add(id);
    if (depth >= maxDepth) continue;
    for (const childId of childrenByParent.get(id) || []) {
      queue.push({ id: childId, depth: depth + 1 });
    }
  }
  return included;
}

function depthOf(id, byId) {
  let d = 0;
  let curr = byId.get(id);
  const seen = new Set([id]);
  while (curr) {
    const pid = parentIdOf(curr);
    if (!pid || !byId.has(pid) || seen.has(pid)) break;
    seen.add(pid);
    d += 1;
    curr = byId.get(pid);
  }
  return d;
}

function mcpPing(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const pageId = (penpot.currentPage && penpot.currentPage.id) || "__default";
  const rev = state.revisionsByPage && state.revisionsByPage[pageId] ? state.revisionsByPage[pageId].current : 0;
  return {
    pong: true,
    activePage: activePageInfo(penpot),
    shapeCount: collected.visible.length,
    revision: rev,
  };
}

function mcpContext(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const rich = message.rich !== false;
  const limitRaw = message.limit ?? message.maxShapes;
  const limit = Math.min(MAX_SHAPES, Math.max(1, Number.isFinite(Number(limitRaw)) ? Math.floor(Number(limitRaw)) : 500));
  const offset = Math.max(0, Number.isFinite(Number(message.offset)) ? Math.floor(Number(message.offset)) : 0);
  const maxDepth = Number.isFinite(Number(message.depth)) && Number(message.depth) >= 0 ? Math.floor(Number(message.depth)) : Infinity;
  const typeFilter = Array.isArray(message.types) && message.types.length ? new Set(message.types.map(String)) : null;

  const collected = collectRichShapes(penpot);
  const allSummarized = collected.visible.map((shape) => collected.summarize(shape, rich));
  const revision = recordRevision(penpot, state, allSummarized, false);

  let filtered = collected.visible;
  if (typeof message.boardId === "string" && message.boardId) {
    if (!collected.byId.has(message.boardId)) {
      throw new Error(`Shape "${message.boardId}" was not found on the current page`);
    }
    const subtree = collectSubtreeIds(message.boardId, collected.childrenByParent, maxDepth);
    filtered = filtered.filter((shape) => subtree.has(shape.id));
  } else if (Number.isFinite(maxDepth)) {
    filtered = filtered.filter((shape) => depthOf(shape.id, collected.byId) <= maxDepth);
  }

  if (typeFilter) {
    filtered = filtered.filter((shape) => {
      const normalized = RICH_TYPE_FROM_PENPOT[shape.type] || shape.type;
      return typeFilter.has(normalized) || typeFilter.has(shape.type);
    });
  }

  const pageSlice = filtered.slice(offset, offset + limit);
  const shapes = pageSlice.map((shape) => collected.summarize(shape, rich));
  const selectionIds = Array.isArray(penpot.selection)
    ? penpot.selection.map((s) => s && s.id).filter((id) => id && !collected.hidden.has(id))
    : [];

  return {
    activePage: activePageInfo(penpot),
    pages: listPages(penpot),
    selectionIds,
    revision,
    totalShapes: filtered.length,
    offset,
    limit,
    hasMore: offset + shapes.length < filtered.length,
    truncated: offset + shapes.length < filtered.length,
    shapes,
  };
}

function mcpShape(penpot, message) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const target = collected.byId.get(message.shapeId);
  if (!target) throw new Error(`Shape "${message.shapeId}" was not found on the current page`);
  const shape = collected.summarize(target, true);
  let children;
  if (message.includeChildren) {
    const childIds = collected.childrenByParent.get(target.id) || [];
    children = childIds.map((id) => collected.byId.get(id)).filter(Boolean).map((s) => collected.summarize(s, true));
  }
  return clean({ activePage: activePageInfo(penpot), shape, children });
}

function mcpShapeTree(penpot, message) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const maxDepth = Number.isFinite(Number(message.maxDepth)) && Number(message.maxDepth) >= 0 ? Math.floor(Number(message.maxDepth)) : 10;

  const buildNode = (id, depth) => {
    const shape = collected.byId.get(id);
    if (!shape) return null;
    const childIds = collected.childrenByParent.get(id) || [];
    const node = clean({
      id: shape.id,
      type: RICH_TYPE_FROM_PENPOT[shape.type] || shape.type,
      name: shape.name || "",
      bounds: { x: int(shape.x), y: int(shape.y), width: int(shape.width), height: int(shape.height) },
      visible: shape.hidden === true ? false : true,
      locked: shape.blocked === true ? true : false,
      childCount: childIds.length,
    });
    if (depth < maxDepth && childIds.length) {
      node.children = childIds.map((cid) => buildNode(cid, depth + 1)).filter(Boolean);
    }
    return node;
  };

  if (typeof message.rootId === "string" && message.rootId) {
    if (!collected.byId.has(message.rootId)) throw new Error(`Shape "${message.rootId}" was not found on the current page`);
    return { activePage: activePageInfo(penpot), tree: [buildNode(message.rootId, 0)] };
  }
  const roots = collected.childrenByParent.get(ROOT_ID) || [];
  return {
    activePage: activePageInfo(penpot),
    totalShapes: collected.visible.length,
    tree: roots.map((rid) => buildNode(rid, 0)).filter(Boolean),
  };
}

function mcpSearch(penpot, message) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const query = typeof message.query === "string" ? message.query.trim().toLowerCase() : "";
  const typeFilter = Array.isArray(message.types) && message.types.length ? new Set(message.types.map(String)) : null;
  const limit = Math.min(200, Math.max(1, Number.isFinite(Number(message.limit)) ? Math.floor(Number(message.limit)) : 50));

  let candidates = collected.visible;
  if (typeof message.boardId === "string" && message.boardId) {
    if (!collected.byId.has(message.boardId)) throw new Error(`Shape "${message.boardId}" was not found on the current page`);
    const subtree = collectSubtreeIds(message.boardId, collected.childrenByParent);
    candidates = candidates.filter((s) => subtree.has(s.id));
  }

  const matches = [];
  for (const raw of candidates) {
    const summary = collected.summarize(raw, true);
    if (typeFilter && !typeFilter.has(summary.type) && !typeFilter.has(raw.type)) continue;
    if (message.hasImage === true && !summary.hasImageFill) continue;
    if (query) {
      const nameHit = typeof summary.name === "string" && summary.name.toLowerCase().includes(query);
      const textHit = typeof summary.text === "string" && summary.text.toLowerCase().includes(query);
      if (!nameHit && !textHit) continue;
    }
    matches.push(summary);
    if (matches.length >= limit) break;
  }

  return {
    activePage: activePageInfo(penpot),
    totalMatches: matches.length,
    shapes: matches,
  };
}

function mcpContextDiff(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const sinceRevision = Number(message.sinceRevision);
  if (!Number.isInteger(sinceRevision) || sinceRevision < 1) {
    throw new Error("sinceRevision must be a positive integer");
  }
  const collected = collectRichShapes(penpot);
  const currentShapes = collected.visible.map((s) => collected.summarize(s, true));
  const currentRevision = recordRevision(penpot, state, currentShapes, false);
  const pageId = (penpot.currentPage && penpot.currentPage.id) || "__default";
  const bucket = state.revisionsByPage && state.revisionsByPage[pageId];
  const prevMap = bucket && bucket.snapshots.get(sinceRevision);
  if (!prevMap) {
    throw new Error(`Revision ${sinceRevision} is no longer cached (current revision is ${currentRevision}); fetch full get_design_context`);
  }

  const currMap = new Map(currentShapes.map((s) => [s.id, s]));
  const added = [];
  const updated = [];
  const deleted = [];

  for (const [id, curr] of currMap.entries()) {
    const prev = prevMap.get(id);
    if (!prev) {
      added.push(curr);
    } else if (JSON.stringify(prev) !== JSON.stringify(curr)) {
      updated.push(curr);
    }
  }
  for (const id of prevMap.keys()) {
    if (!currMap.has(id)) deleted.push(id);
  }

  return {
    activePage: activePageInfo(penpot),
    fromRevision: sinceRevision,
    toRevision: currentRevision,
    added,
    updated,
    deleted,
  };
}

function mcpCanvasBounds(penpot, message) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const roots = (collected.childrenByParent.get(ROOT_ID) || []).map((id) => collected.byId.get(id)).filter(Boolean);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const shape of collected.visible) {
    const x = num(shape.x);
    const y = num(shape.y);
    const w = num(shape.width);
    const h = num(shape.height);
    if (x === undefined || y === undefined || w === undefined || h === undefined) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + w > maxX) maxX = x + w;
    if (y + h > maxY) maxY = y + h;
  }

  const empty = !Number.isFinite(minX);
  const boards = roots
    .filter((s) => s.type === "board")
    .map((b) => ({
      id: b.id,
      name: b.name || "",
      x: int(b.x),
      y: int(b.y),
      width: int(b.width),
      height: int(b.height),
      childCount: (collected.childrenByParent.get(b.id) || []).length,
    }));

  return {
    activePage: activePageInfo(penpot),
    empty,
    totalShapes: collected.visible.length,
    bounds: empty ? null : { minX: int(minX), minY: int(minY), maxX: int(maxX), maxY: int(maxY), width: int(maxX - minX), height: int(maxY - minY) },
    boards,
  };
}

function mcpAssetsUsed(penpot, message) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const usedIds = new Set();
  for (const shape of collected.visible) {
    const meta = readImageMeta(shape);
    if (meta && meta.imageId) usedIds.add(meta.imageId);
    if (Array.isArray(shape.fills)) {
      for (const f of shape.fills) {
        if (f && f.fillImage && f.fillImage.id) usedIds.add(f.fillImage.id);
      }
    }
  }
  return { activePage: activePageInfo(penpot), imageIds: [...usedIds] };
}

function mcpSelection(penpot, message) {
  ensureTargetPage(penpot, message && message.pageId);
  const collected = collectRichShapes(penpot);
  const selectedIds = new Set(
    (Array.isArray(penpot.selection) ? penpot.selection : []).map((s) => s && s.id).filter((id) => id && collected.byId.has(id)),
  );
  const memo = new Map();
  const inSelection = (shape) => {
    if (memo.has(shape.id)) return memo.get(shape.id);
    if (selectedIds.has(shape.id)) { memo.set(shape.id, true); return true; }
    memo.set(shape.id, false);
    const parent = collected.byId.get(parentIdOf(shape));
    const hit = parent ? inSelection(parent) : false;
    memo.set(shape.id, hit);
    return hit;
  };
  const selection = collected.visible.filter(inSelection).slice(0, MAX_SHAPES).map((shape) => collected.summarize(shape, true));
  return {
    activePage: activePageInfo(penpot),
    selectionIds: [...selectedIds],
    selection,
  };
}

function resolveExportScale(target, message) {
  const tw = num(target.width) || 0;
  const th = num(target.height) || 0;
  let scale = Number.isFinite(Number(message.scale)) ? Number(message.scale) : 1;
  const reqW = num(message.width);
  const reqH = num(message.height);
  if (reqW && reqW > 0 && tw > 0) {
    scale = reqW / tw;
    if (reqH && reqH > 0 && th > 0) scale = Math.min(scale, reqH / th);
  } else if (reqH && reqH > 0 && th > 0) {
    scale = reqH / th;
  }
  return Math.min(4, Math.max(0.25, Math.round(scale * 1000) / 1000));
}

async function exportSingleTarget(target, message, yieldFn = defaultYield) {
  const w = num(target.width);
  const h = num(target.height);
  if (target.id === ROOT_ID || !(w >= 1) || !(h >= 1)) {
    throw new Error(`Cannot export zero-width or zero-height shape "${target.id}" (${w ?? 0}x${h ?? 0})`);
  }
  if (typeof target.export !== "function") {
    throw new Error("This Penpot runtime does not support shape.export()");
  }
  const format = message.format === "jpeg" || message.format === "jpg" ? "jpeg" : "png";
  const mimeType = format === "jpeg" ? "image/jpeg" : "image/png";
  const scale = resolveExportScale(target, message);
  const maxBytes = Number.isFinite(Number(message.maxBytes)) && Number(message.maxBytes) > 0
    ? Math.min(8 * 1024 * 1024, Math.floor(Number(message.maxBytes)))
    : MAX_EXPORT_PNG_BYTES;

  const exportOpts = { type: format, scale };
  if (typeof message.background === "string" && message.background && message.background !== "transparent") {
    exportOpts.background = message.background;
  }

  const raw = await target.export(exportOpts);
  await yieldFn();
  const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : null;
  if (!bytes || !bytes.byteLength) {
    throw new Error(`Penpot returned an empty ${format.toUpperCase()} export`);
  }
  if (bytes.byteLength > maxBytes) {
    const limitMb = maxBytes / 1024 / 1024;
    const limitStr = Number.isInteger(limitMb) ? String(limitMb) : limitMb.toFixed(1);
    throw new Error(`Exported ${format.toUpperCase()} is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB (limit ${limitStr} MB); try a smaller scale or a specific shapeId`);
  }

  return {
    shapeId: target.id,
    name: target.name || "",
    width: int(w),
    height: int(h),
    scale,
    format,
    mimeType,
    bytes: bytes.byteLength,
    base64: encodeBase64(bytes),
  };
}

async function mcpExportPng(penpot, message, hooks = {}) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const visible = collected.visible;
  const yieldFn = hooks.yieldFn || defaultYield;

  let target = null;
  const explicitId = typeof message.shapeId === "string" && message.shapeId
    ? message.shapeId
    : (typeof message.boardId === "string" && message.boardId ? message.boardId : null);

  if (explicitId) {
    const found = findShape(penpot, explicitId);
    if (!found || collected.hidden.has(found.id)) throw new Error(`Shape "${explicitId}" was not found on the current page`);
    target = found;
  } else if (message.selectionOnly) {
    const firstSelected = (Array.isArray(penpot.selection) ? penpot.selection : []).find((s) => s && !collected.hidden.has(s.id));
    if (!firstSelected) throw new Error("No shape is currently selected on this page");
    target = firstSelected;
  } else if (message.region && typeof message.region === "object") {
    // Find top-level board intersecting the requested region.
    const r = message.region;
    const rx = num(r.x) ?? 0;
    const ry = num(r.y) ?? 0;
    const rw = num(r.width) ?? 0;
    const rh = num(r.height) ?? 0;
    if (!(rw > 0) || !(rh > 0)) throw new Error("Invalid export region: zero-width or zero-height region");
    const topLevel = visible.filter((shape) => !parentIdOf(shape));
    target = topLevel.find((s) => {
      const sx = num(s.x) ?? 0;
      const sy = num(s.y) ?? 0;
      const sw = num(s.width) ?? 0;
      const sh = num(s.height) ?? 0;
      return sx < rx + rw && sx + sw > rx && sy < ry + rh && sy + sh > ry;
    }) || topLevel[0] || null;
  } else {
    const firstSelected = (Array.isArray(penpot.selection) ? penpot.selection : []).find((s) => s && !collected.hidden.has(s.id));
    if (firstSelected) target = firstSelected;
    else {
      const topLevel = visible.filter((shape) => !parentIdOf(shape));
      target = topLevel.find((shape) => shape.type === "board") || topLevel[0] || visible[0] || null;
    }
  }
  if (!target) throw new Error("No board or shape to export on this page (empty canvas)");
  return await exportSingleTarget(target, message, yieldFn);
}

async function mcpExportBatch(penpot, state, message, hooks = {}) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const yieldFn = hooks.yieldFn || defaultYield;
  const onProgress = hooks.onProgress;
  const operationId = message.operationId || null;
  const requestId = message.requestId || null;
  const isCancelled = () => Boolean(operationId && state.cancelledOps && state.cancelledOps.has(operationId));

  let targets = [];
  if (Array.isArray(message.boardIds) && message.boardIds.length) {
    for (const id of message.boardIds) {
      const found = findShape(penpot, id);
      if (found && !collected.hidden.has(found.id)) targets.push(found);
      else targets.push({ _missingId: id });
    }
  } else {
    const topLevel = collected.visible.filter((shape) => !parentIdOf(shape));
    targets = topLevel.filter((shape) => shape.type === "board");
    if (!targets.length && topLevel.length) targets = topLevel;
  }

  if (!targets.length) throw new Error("No board or shape to export on this page (empty canvas)");

  const exports = [];
  const failed = [];
  const totalActions = targets.length;
  let completedActions = 0;
  let cancelled = false;

  for (const target of targets) {
    if (isCancelled()) {
      cancelled = true;
      break;
    }
    if (target._missingId) {
      failed.push({ boardId: target._missingId, error: `Shape "${target._missingId}" was not found on the current page` });
    } else {
      try {
        const exported = await exportSingleTarget(target, message, yieldFn);
        exports.push({ boardId: exported.shapeId, ...exported });
      } catch (error) {
        failed.push({ boardId: target.id, name: target.name || "", error: error && error.message ? error.message : String(error) });
      }
    }
    completedActions += 1;
    if (typeof onProgress === "function") {
      onProgress({
        requestId,
        operationId,
        completedActions,
        totalActions,
        progress: Math.round((completedActions / totalActions) * 10000) / 100,
        phase: "exporting",
      });
    }
    await yieldFn();
  }

  return {
    activePage: activePageInfo(penpot),
    exports,
    failed,
    cancelled,
    totalActions,
    completedActions,
  };
}

function mcpSwitchPage(penpot, pageId) {
  const pages = penpot.currentFile && Array.isArray(penpot.currentFile.pages) ? penpot.currentFile.pages : [];
  const page = pages.find((item) => item && item.id === pageId);
  if (!page) throw new Error(`Page "${pageId}" was not found in this file`);
  if (typeof penpot.openPage !== "function") throw new Error("This Penpot runtime does not support penpot.openPage()");
  penpot.openPage(page);
  return { activePage: { id: page.id, name: page.name || "" } };
}

// ---- Phase 3: High-level canvas operations ----

function requireShapes(penpot, ids) {
  const shapes = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    const s = findShape(penpot, id);
    if (!s) throw new Error(`Shape "${id}" was not found on the current page`);
    shapes.push(s);
  }
  return shapes;
}

function mcpCreateFrame(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const block = penpot.history.undoBlockBegin();
  try {
    const parent = message.parentId ? findShape(penpot, message.parentId) : null;
    if (message.parentId && !parent) throw new Error(`Parent board "${message.parentId}" was not found`);
    const entry = {
      type: "board",
      name: message.name || "Frame",
      x: Number(message.x) || 0,
      y: Number(message.y) || 0,
      width: Math.max(1, Number(message.width) || 390),
      height: Math.max(1, Number(message.height) || 844),
      fill: message.fill,
      fills: message.fills,
      stroke: message.stroke,
      strokeWidth: message.strokeWidth,
      radius: message.radius,
      cornerRadii: message.cornerRadii,
      shadows: message.shadows,
      blur: message.blur,
      opacity: message.opacity,
      clipContent: message.clipContent,
      layout: message.layout,
      grid: message.grid,
    };
    const board = createShape(penpot, entry, parent, null, null, null);
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { shape: collected.summarize(board, true), revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpAutoLayout(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const block = penpot.history.undoBlockBegin();
  try {
    let board = null;
    if (message.boardId) {
      board = findShape(penpot, message.boardId);
      if (!board) throw new Error(`Shape "${message.boardId}" was not found on the current page`);
      if (board.type !== "board") throw new Error(`Shape "${message.boardId}" is a ${board.type}, not a board`);
    } else if (Array.isArray(message.shapeIds) && message.shapeIds.length) {
      const children = requireShapes(penpot, message.shapeIds);
      const minX = Math.min(...children.map((s) => num(s.x) ?? 0));
      const minY = Math.min(...children.map((s) => num(s.y) ?? 0));
      const maxX = Math.max(...children.map((s) => (num(s.x) ?? 0) + (num(s.width) ?? 0)));
      const maxY = Math.max(...children.map((s) => (num(s.y) ?? 0) + (num(s.height) ?? 0)));
      const pad = Number(message.layout?.padding) || 0;
      const commonParent = children[0].parent && children[0].parent.id !== ROOT_ID ? children[0].parent : null;
      board = penpot.createBoard();
      board.name = message.name || "Auto Layout";
      board.resize(Math.max(1, maxX - minX + pad * 2), Math.max(1, maxY - minY + pad * 2));
      place(penpot, board, commonParent, minX - pad, minY - pad);
      if (message.fill !== undefined) setFill(board, message.fill);
      else board.fills = [];
      for (const child of children) board.appendChild(child);
    } else {
      throw new Error("Either boardId or shapeIds is required");
    }

    if (message.grid) setGridLayout(board, message.grid);
    else setLayout(board, message.layout || { direction: "column", gap: 8, padding: 16 });

    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { board: collected.summarize(board, true), revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpGroup(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const shapes = requireShapes(penpot, message.shapeIds);
  if (!shapes.length) throw new Error("At least one shapeId is required to group");
  if (typeof penpot.group !== "function") throw new Error("This Penpot runtime does not support penpot.group()");
  const block = penpot.history.undoBlockBegin();
  try {
    const group = penpot.group(shapes);
    if (message.name) group.name = message.name;
    if (message.masked === true) group.masked = true;
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { groupId: group.id, name: group.name || "", masked: Boolean(group.masked), memberIds: shapes.map((s) => s.id), revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpUngroup(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const group = findShape(penpot, message.groupId);
  if (!group) throw new Error(`Shape "${message.groupId}" was not found on the current page`);
  if (group.type !== "group") throw new Error(`Shape "${message.groupId}" is a ${group.type}, not a group`);
  const block = penpot.history.undoBlockBegin();
  try {
    const childIds = Array.isArray(group.children) ? group.children.map((c) => c.id) : [];
    if (typeof penpot.ungroup === "function") {
      penpot.ungroup(group);
    } else if (typeof group.ungroup === "function") {
      group.ungroup();
    } else {
      throw new Error("This Penpot runtime does not support ungroup()");
    }
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { ungroupedId: message.groupId, releasedChildIds: childIds, revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpDuplicate(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const source = findShape(penpot, message.shapeId);
  if (!source) throw new Error(`Shape "${message.shapeId}" was not found on the current page`);
  const offsetX = Number.isFinite(Number(message.offsetX)) ? Number(message.offsetX) : 20;
  const offsetY = Number.isFinite(Number(message.offsetY)) ? Number(message.offsetY) : 20;
  const block = penpot.history.undoBlockBegin();
  try {
    let clone;
    if (typeof source.clone === "function") {
      clone = source.clone();
    } else {
      const s = summarizeShape(source, TYPE_FROM_PENPOT[source.type] || "rect", parentIdOf(source), { rich: false });
      clone = createShape(penpot, { ...s, id: "dup", x: s.x + offsetX, y: s.y + offsetY }, source.parent && source.parent.id !== ROOT_ID ? source.parent : null);
    }
    if (!clone) throw new Error(`Could not duplicate shape "${message.shapeId}"`);
    if (message.parentId) {
      const parent = findShape(penpot, message.parentId);
      if (!parent) throw new Error(`Parent board "${message.parentId}" was not found`);
      place(penpot, clone, parent, (num(source.x) ?? 0) + offsetX, (num(source.y) ?? 0) + offsetY);
    } else {
      clone.x = (num(source.x) ?? 0) + offsetX;
      clone.y = (num(source.y) ?? 0) + offsetY;
    }
    if (message.name) clone.name = message.name;
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { sourceId: source.id, duplicated: collected.summarize(clone, true), revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpReorder(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const shape = findShape(penpot, message.shapeId);
  if (!shape) throw new Error(`Shape "${message.shapeId}" was not found on the current page`);
  const block = penpot.history.undoBlockBegin();
  try {
    const pos = message.position;
    if (pos === "front" && typeof shape.bringToFront === "function") shape.bringToFront();
    else if (pos === "back" && typeof shape.sendToBack === "function") shape.sendToBack();
    else if (pos === "forward" && typeof shape.bringForward === "function") shape.bringForward();
    else if (pos === "backward" && typeof shape.sendBackward === "function") shape.sendBackward();
    else if (Number.isInteger(message.index) && typeof shape.setParentIndex === "function") shape.setParentIndex(message.index);
    else if (pos === "front" || pos === "back" || pos === "forward" || pos === "backward") {
      // Fallback when fake or runtime lacks one specific method
      if (pos === "front" && typeof shape.bringToFront === "function") shape.bringToFront();
    } else {
      throw new Error("position must be one of front, back, forward, backward, or provide index");
    }
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { shapeId: shape.id, position: pos || message.index, revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpAlign(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const shapes = requireShapes(penpot, message.shapeIds);
  if (shapes.length < 2 && !message.relativeToParent) {
    throw new Error("align_shapes requires at least 2 shapeIds (or relativeToParent: true)");
  }
  const alignment = message.alignment;
  const block = penpot.history.undoBlockBegin();
  try {
    let refMinX = Math.min(...shapes.map((s) => num(s.x) ?? 0));
    let refMaxX = Math.max(...shapes.map((s) => (num(s.x) ?? 0) + (num(s.width) ?? 0)));
    let refMinY = Math.min(...shapes.map((s) => num(s.y) ?? 0));
    let refMaxY = Math.max(...shapes.map((s) => (num(s.y) ?? 0) + (num(s.height) ?? 0)));

    if (message.relativeToParent && shapes[0].parent && shapes[0].parent.id !== ROOT_ID) {
      const p = shapes[0].parent;
      refMinX = num(p.x) ?? refMinX;
      refMaxX = refMinX + (num(p.width) ?? 0);
      refMinY = num(p.y) ?? refMinY;
      refMaxY = refMinY + (num(p.height) ?? 0);
    }

    const updated = [];
    for (const s of shapes) {
      const w = num(s.width) ?? 0;
      const h = num(s.height) ?? 0;
      if (alignment === "left") s.x = Math.round(refMinX);
      else if (alignment === "center") s.x = Math.round((refMinX + refMaxX) / 2 - w / 2);
      else if (alignment === "right") s.x = Math.round(refMaxX - w);
      else if (alignment === "top") s.y = Math.round(refMinY);
      else if (alignment === "middle") s.y = Math.round((refMinY + refMaxY) / 2 - h / 2);
      else if (alignment === "bottom") s.y = Math.round(refMaxY - h);
      else throw new Error(`Unknown alignment "${alignment}"`);
      updated.push({ id: s.id, x: int(s.x), y: int(s.y) });
    }
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { alignment, updated, revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpDistribute(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const shapes = requireShapes(penpot, message.shapeIds);
  if (shapes.length < 3 && message.gap === undefined) {
    throw new Error("distribute_shapes requires at least 3 shapeIds (or an explicit gap)");
  }
  const axis = message.axis === "vertical" ? "vertical" : "horizontal";
  const block = penpot.history.undoBlockBegin();
  try {
    const posKey = axis === "horizontal" ? "x" : "y";
    const sizeKey = axis === "horizontal" ? "width" : "height";
    const sorted = [...shapes].sort((a, b) => (num(a[posKey]) ?? 0) - (num(b[posKey]) ?? 0));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    let gap;
    if (Number.isFinite(Number(message.gap))) {
      gap = Number(message.gap);
    } else {
      const span = ((num(last[posKey]) ?? 0) + (num(last[sizeKey]) ?? 0)) - (num(first[posKey]) ?? 0);
      const totalSizes = sorted.reduce((acc, s) => acc + (num(s[sizeKey]) ?? 0), 0);
      gap = (span - totalSizes) / (sorted.length - 1);
    }

    let cursor = num(first[posKey]) ?? 0;
    const updated = [];
    for (const s of sorted) {
      s[posKey] = Math.round(cursor);
      cursor += (num(s[sizeKey]) ?? 0) + gap;
      updated.push({ id: s.id, x: int(s.x), y: int(s.y) });
    }
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { axis, gap: Math.round(gap * 100) / 100, updated, revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpResizeToFit(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const board = findShape(penpot, message.boardId);
  if (!board) throw new Error(`Shape "${message.boardId}" was not found on the current page`);
  const collected = collectRichShapes(penpot);
  const childIds = collected.childrenByParent.get(board.id) || [];
  if (!childIds.length) throw new Error(`Board "${message.boardId}" has no children to fit`);
  const children = childIds.map((id) => collected.byId.get(id)).filter(Boolean);
  const pad = Number.isFinite(Number(message.padding)) ? Math.max(0, Number(message.padding)) : 0;

  const minX = Math.min(...children.map((s) => num(s.x) ?? 0));
  const minY = Math.min(...children.map((s) => num(s.y) ?? 0));
  const maxX = Math.max(...children.map((s) => (num(s.x) ?? 0) + (num(s.width) ?? 0)));
  const maxY = Math.max(...children.map((s) => (num(s.y) ?? 0) + (num(s.height) ?? 0)));
  const newW = Math.max(1, Math.round(maxX - minX + pad * 2));
  const newH = Math.max(1, Math.round(maxY - minY + pad * 2));

  const block = penpot.history.undoBlockBegin();
  try {
    board.x = Math.round(minX - pad);
    board.y = Math.round(minY - pad);
    board.resize(newW, newH);
    const after = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, after.visible.map((s) => after.summarize(s, true)), true);
    return { boardId: board.id, x: int(board.x), y: int(board.y), width: int(board.width), height: int(board.height), revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

const INTERACTIONS_KEY = "html-hub:interactions";

function mcpSetInteraction(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const shape = findShape(penpot, message.shapeId);
  if (!shape) throw new Error(`Shape "${message.shapeId}" was not found on the current page`);
  const trigger = message.trigger || "click";
  const actionType = message.action || "navigate-to";
  const dest = message.destinationBoardId ? findShape(penpot, message.destinationBoardId) : null;
  if (message.destinationBoardId && !dest) {
    throw new Error(`Destination board "${message.destinationBoardId}" was not found on the current page`);
  }

  const block = penpot.history.undoBlockBegin();
  try {
    let nativeApplied = false;
    if (typeof shape.addInteraction === "function") {
      const actionSpec = actionType === "open-url"
        ? { type: "open-url", url: message.url || "" }
        : actionType === "previous-screen"
          ? { type: "previous-screen" }
          : {
            type: actionType,
            destination: dest,
            preserveScrollPosition: Boolean(message.preserveScroll),
            ...(message.animation ? { animation: message.animation } : {}),
          };
      shape.addInteraction(trigger, actionSpec);
      nativeApplied = true;
    }
    const spec = clean({
      trigger,
      action: actionType,
      destinationBoardId: message.destinationBoardId || undefined,
      url: message.url || undefined,
      animation: message.animation || undefined,
      preserveScroll: Boolean(message.preserveScroll) || undefined,
    });
    if (typeof shape.setPluginData === "function") {
      let existing = [];
      try { existing = JSON.parse(shape.getPluginData(INTERACTIONS_KEY) || "[]"); } catch {}
      if (!Array.isArray(existing)) existing = [];
      existing.push(spec);
      shape.setPluginData(INTERACTIONS_KEY, JSON.stringify(existing.slice(-20)));
    }
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { shapeId: shape.id, interaction: spec, nativeApplied, revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

// ---- Phase 3: Native Penpot Components & Library Tokens ----

function safeLibrary(penpot) {
  try { return penpot.library || null; } catch { return null; }
}

function getAllComponents(penpot) {
  const result = [];
  const library = safeLibrary(penpot);
  const local = library && library.local;
  if (local && Array.isArray(local.components)) {
    for (const c of local.components) result.push({ component: c, library: "local", libraryId: local.id || "local", libraryName: local.name || "Local" });
  }
  const connected = library && Array.isArray(library.connected) ? library.connected : [];
  for (const lib of connected) {
    if (lib && Array.isArray(lib.components)) {
      for (const c of lib.components) result.push({ component: c, library: "connected", libraryId: lib.id || "", libraryName: lib.name || "" });
    }
  }
  return result;
}

function summarizeComponentEntry(entry, pageShapes) {
  const c = entry.component;
  const instances = pageShapes.filter((s) => componentIdOf(s) === c.id).map((s) => s.id);
  const fullName = c.path ? `${c.path} / ${c.name}` : (c.name || "");
  return clean({
    id: c.id,
    name: c.name || "",
    path: c.path || undefined,
    fullName,
    library: entry.library,
    libraryId: entry.libraryId,
    libraryName: entry.libraryName,
    instanceCountOnPage: instances.length,
    instanceIdsOnPage: instances,
  });
}

function mcpComponentsList(penpot, message) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const query = typeof message.query === "string" ? message.query.trim().toLowerCase() : "";
  const all = getAllComponents(penpot)
    .map((entry) => summarizeComponentEntry(entry, collected.visible))
    .filter((c) => !query || c.fullName.toLowerCase().includes(query) || c.name.toLowerCase().includes(query));
  return { total: all.length, components: all };
}

function mcpComponentGet(penpot, message) {
  ensureTargetPage(penpot, message.pageId);
  const collected = collectRichShapes(penpot);
  const match = getAllComponents(penpot).find((e) => e.component.id === message.componentId);
  if (!match) throw new Error(`Component "${message.componentId}" was not found in local or connected libraries`);
  const summary = summarizeComponentEntry(match, collected.visible);
  const main = typeof match.component.mainInstance === "function" ? match.component.mainInstance() : null;
  const variants = getAllComponents(penpot)
    .filter((e) => e.component.id !== match.component.id && (e.component.path === match.component.name || (match.component.path && e.component.path === match.component.path)))
    .map((e) => ({ id: e.component.id, name: e.component.name, path: e.component.path || "" }));
  return clean({
    component: summary,
    mainShape: main ? collected.summarize(main, true) : undefined,
    variants,
  });
}

function mcpComponentCreate(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const lib = safeLibrary(penpot);
  const local = lib && lib.local;
  if (!local || typeof local.createComponent !== "function") {
    throw new Error("This Penpot runtime does not support penpot.library.local.createComponent()");
  }
  const shapes = requireShapes(penpot, message.shapeIds);
  if (!shapes.length) throw new Error("At least one shapeId is required to create a component");
  const block = penpot.history.undoBlockBegin();
  try {
    const component = local.createComponent(shapes);
    if (message.name) component.name = message.name;
    if (message.path !== undefined) component.path = message.path;
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return {
      component: summarizeComponentEntry({ component, library: "local", libraryId: local.id || "local", libraryName: local.name || "Local" }, collected.visible),
      revision,
    };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpComponentInstantiate(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const match = getAllComponents(penpot).find((e) => e.component.id === message.componentId);
  if (!match) throw new Error(`Component "${message.componentId}" was not found`);
  if (typeof match.component.instance !== "function") {
    throw new Error("This Penpot runtime does not support component.instance()");
  }
  const parent = message.parentId ? findShape(penpot, message.parentId) : null;
  if (message.parentId && !parent) throw new Error(`Parent board "${message.parentId}" was not found`);
  const block = penpot.history.undoBlockBegin();
  try {
    const inst = match.component.instance();
    if (!inst) throw new Error(`Could not instantiate component "${message.componentId}"`);
    if (message.width > 0 && message.height > 0 && typeof inst.resize === "function") {
      inst.resize(Number(message.width), Number(message.height));
    }
    place(penpot, inst, parent, message.x !== undefined ? Number(message.x) : undefined, message.y !== undefined ? Number(message.y) : undefined);
    if (message.name) inst.name = message.name;
    // Apply optional text/style overrides by child name inside the instance
    if (message.overrides && typeof message.overrides === "object") {
      const descendants = typeof inst.findShapes === "function"
        ? inst.findShapes()
        : (Array.isArray(inst.children) ? inst.children : []);
      for (const [childName, override] of Object.entries(message.overrides)) {
        const target = descendants.find((d) => d && d.name === childName);
        if (!target) continue;
        if (typeof override === "string" && target.type === "text") target.characters = override;
        else if (override && typeof override === "object") applyStyle(target, override, target.type === "text");
      }
    }
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return { componentId: match.component.id, instance: collected.summarize(inst, true), revision };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpComponentVariant(penpot, state, message) {
  ensureTargetPage(penpot, message.pageId);
  const lib = safeLibrary(penpot);
  const local = lib && lib.local;
  if (!local || typeof local.createComponent !== "function") {
    throw new Error("This Penpot runtime does not support penpot.library.local.createComponent()");
  }
  const baseMatch = message.componentId ? getAllComponents(penpot).find((e) => e.component.id === message.componentId) : null;
  const shapes = requireShapes(penpot, message.shapeIds);
  if (!shapes.length) throw new Error("At least one shapeId is required to create a component variant");
  const baseName = message.componentName || (baseMatch ? (baseMatch.component.path || baseMatch.component.name) : "Component");
  const variantName = message.variantName || "Variant";
  const block = penpot.history.undoBlockBegin();
  try {
    const component = local.createComponent(shapes);
    component.path = baseName;
    component.name = variantName;
    const collected = collectRichShapes(penpot);
    const revision = recordRevision(penpot, state, collected.visible.map((s) => collected.summarize(s, true)), true);
    return {
      variant: summarizeComponentEntry({ component, library: "local", libraryId: local.id || "local", libraryName: local.name || "Local" }, collected.visible),
      revision,
    };
  } finally {
    penpot.history.undoBlockFinish(block);
  }
}

function mcpTokensRead(penpot) {
  const lib = safeLibrary(penpot);
  const local = lib && lib.local;
  const colors = local && Array.isArray(local.colors)
    ? local.colors.map((c) => clean({ id: c.id, name: c.name, path: c.path || undefined, color: c.color, opacity: c.opacity }))
    : [];
  const typographies = local && Array.isArray(local.typographies)
    ? local.typographies.map((t) => clean({
      id: t.id, name: t.name, path: t.path || undefined,
      fontFamily: t.fontFamily, fontSize: t.fontSize, fontWeight: t.fontWeight, lineHeight: t.lineHeight, letterSpacing: t.letterSpacing,
    }))
    : [];
  return { colors, typographies };
}

function mcpTokensSync(penpot, message) {
  const lib = safeLibrary(penpot);
  const local = lib && lib.local;
  if (!local) return { synced: [], unsupported: true };
  const synced = [];
  for (const tok of Array.isArray(message.tokens) ? message.tokens : []) {
    if (tok.category === "color" && typeof local.createColor === "function") {
      const hex = typeof tok.value === "string" ? tok.value : tok.value?.color;
      if (!hex) continue;
      const existing = Array.isArray(local.colors) ? local.colors.find((c) => (tok.penpotId && c.id === tok.penpotId) || c.name === tok.name) : null;
      const target = existing || local.createColor();
      target.name = tok.name;
      target.color = hex;
      if (typeof tok.value === "object" && tok.value.opacity !== undefined) target.opacity = tok.value.opacity;
      synced.push({ tokenId: tok.id, penpotId: target.id, category: "color" });
    } else if (tok.category === "typography" && typeof local.createTypography === "function") {
      const val = tok.value && typeof tok.value === "object" ? tok.value : {};
      const existing = Array.isArray(local.typographies) ? local.typographies.find((t) => (tok.penpotId && t.id === tok.penpotId) || t.name === tok.name) : null;
      const target = existing || local.createTypography();
      target.name = tok.name;
      if (val.fontFamily) target.fontFamily = String(val.fontFamily);
      if (val.fontSize) target.fontSize = String(val.fontSize);
      if (val.fontWeight) target.fontWeight = String(val.fontWeight);
      if (val.lineHeight) target.lineHeight = String(val.lineHeight);
      if (val.letterSpacing) target.letterSpacing = String(val.letterSpacing);
      synced.push({ tokenId: tok.id, penpotId: target.id, category: "typography" });
    }
  }
  return { synced, unsupported: false };
}

export function handleRequest(penpot, message, state, hooks = {}) {
  switch (message.type) {
    case "summary-request":
      state.summary = summarizePage(penpot);
      return state.summary;
    case "preview":
      return buildPreview(penpot, message.changes || {}, message.messageId, state.media);
    case "apply":
      return applyPreview(penpot, message, state);
    case "discard":
      removePreview(penpot, message.groupId);
      return null;
    case "cleanup":
      return cleanupPreviews(penpot, Array.isArray(message.keep) ? message.keep : []);
    case "mcp-ping":
      return mcpPing(penpot, state, message);
    case "mcp-context":
      return mcpContext(penpot, state, message);
    case "mcp-shape":
      return mcpShape(penpot, message);
    case "mcp-shape-tree":
      return mcpShapeTree(penpot, message);
    case "mcp-search":
      return mcpSearch(penpot, message);
    case "mcp-context-diff":
      return mcpContextDiff(penpot, state, message);
    case "mcp-canvas-bounds":
      return mcpCanvasBounds(penpot, message);
    case "mcp-assets-used":
      return mcpAssetsUsed(penpot, message);
    case "mcp-selection":
      return mcpSelection(penpot, message);
    case "mcp-export-png":
      return mcpExportPng(penpot, message, hooks);
    case "mcp-export-batch":
      return mcpExportBatch(penpot, state, message, hooks);
    case "mcp-apply": {
      ensureTargetPage(penpot, message.pageId);
      // Optimistic concurrency control: detect concurrent user/agent canvas edits before mutating.
      if (Number.isInteger(message.expectedRevision)) {
        const beforeRich = collectRichShapes(penpot);
        const currentRev = recordRevision(penpot, state, beforeRich.visible.map((s) => beforeRich.summarize(s, true)), false);
        if (currentRev !== message.expectedRevision) {
          throw new Error(`Revision conflict: expected revision ${message.expectedRevision}, but canvas is at revision ${currentRev} (modified concurrently)`);
        }
      }
      const basis = summarizePage(penpot);
      state.summary = basis;
      const opId = message.operationId || null;
      return applyChangesAsync(penpot, message.changes || {}, basis, state.media, {
        batchSize: message.batchSize,
        operationId: opId,
        requestId: message.requestId || null,
        onProgress: hooks.onProgress,
        yieldFn: hooks.yieldFn,
        rollbackOnError: Boolean(message.rollbackOnError),
        resumeTempIdMap: message.resumeTempIdMap || {},
        imageMeta: message.imageMeta || {},
        isCancelled: () => Boolean(opId && state.cancelledOps && state.cancelledOps.has(opId)),
        shouldRollbackOnCancel: () => !(opId && state.cancelNoRollback && state.cancelNoRollback.has(opId)),
      }).then((res) => {
        const after = collectRichShapes(penpot);
        const rev = recordRevision(penpot, state, after.visible.map((s) => after.summarize(s, true)), true);
        if (opId && state.cancelledOps) state.cancelledOps.delete(opId);
        if (opId && state.cancelNoRollback) state.cancelNoRollback.delete(opId);
        return { ...res, revision: rev };
      });
    }
    case "mcp-switch-page":
      return mcpSwitchPage(penpot, message.pageId);
    case "mcp-create-frame":
      return mcpCreateFrame(penpot, state, message);
    case "mcp-auto-layout":
      return mcpAutoLayout(penpot, state, message);
    case "mcp-group":
      return mcpGroup(penpot, state, message);
    case "mcp-ungroup":
      return mcpUngroup(penpot, state, message);
    case "mcp-duplicate":
      return mcpDuplicate(penpot, state, message);
    case "mcp-reorder":
      return mcpReorder(penpot, state, message);
    case "mcp-align":
      return mcpAlign(penpot, state, message);
    case "mcp-distribute":
      return mcpDistribute(penpot, state, message);
    case "mcp-resize-to-fit":
      return mcpResizeToFit(penpot, state, message);
    case "mcp-set-interaction":
      return mcpSetInteraction(penpot, state, message);
    case "mcp-components-list":
      return mcpComponentsList(penpot, message);
    case "mcp-component-get":
      return mcpComponentGet(penpot, message);
    case "mcp-component-create":
      return mcpComponentCreate(penpot, state, message);
    case "mcp-component-instantiate":
      return mcpComponentInstantiate(penpot, state, message);
    case "mcp-component-variant":
      return mcpComponentVariant(penpot, state, message);
    case "mcp-tokens-read":
      return mcpTokensRead(penpot);
    case "mcp-tokens-sync":
      return mcpTokensSync(penpot, message);
    default:
      throw new Error(`Unknown request: ${message.type}`);
  }
}
