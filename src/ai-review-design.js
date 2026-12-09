// Layout review for the design AI loop (counterpart of src/ai-review.js for drawings) plus
// comprehensive deterministic UI quality validation (`validateLayout`) for Penpot MCP.
// Pure and deterministic.

const MAX_ISSUES = 20;
const TOLERANCE = 1; // px of slack on edges
const FIT_TOLERANCE = 1.15;
const CHAR_WIDTH = 0.55; // × fontSize
const LINE_HEIGHT = 1.3; // × fontSize
const DEFAULT_FONT_SIZE = 14;
const MOVE_FIELDS = ["x", "y", "width", "height", "parentId", "text", "fontSize"];

/**
 * @param summary  shapes the browser sent ({ id, type, name?, parentId?, x, y, width, height, text?, fontSize?, layout? })
 * @param changes  validated { add, update, delete }
 * @param extra    problems found earlier (e.g. entries dropped by validation), listed first
 * @returns string[] short problems, at most MAX_ISSUES
 */
export function reviewDesignProposal(summary, changes, extra = []) {
  const issues = [...extra];
  const deleted = new Set(changes.delete || []);

  const shapes = new Map();
  for (const shape of summary) {
    if (!deleted.has(shape.id)) shapes.set(shape.id, { ...shape, touched: false, fresh: false });
  }
  for (const change of changes.update || []) {
    const shape = shapes.get(change.id);
    if (!shape) continue;
    const changed = MOVE_FIELDS.some((key) => change[key] !== undefined && change[key] !== shape[key]);
    for (const [key, value] of Object.entries(change)) if (value !== "" || key !== "parentId") shape[key] = value;
    if (change.parentId === "") delete shape.parentId;
    shape.touched ||= changed;
  }
  for (const entry of changes.add || []) shapes.set(entry.id, { ...entry, touched: true, fresh: true });

  const all = [...shapes.values()].filter((shape) => [shape.x, shape.y, shape.width, shape.height].every(Number.isFinite));
  const name = (shape) => (shape.name && shape.name !== shape.id ? `"${shape.id}" (${oneLine(shape.name)})` : `"${shape.id}"`);
  const boardName = (shape) => (shape.name ? `${oneLine(shape.name)}` : shape.id);
  const reported = new Set();

  for (const shape of all) {
    if (!shape.touched) continue;

    // Sticking out of its board.
    const parent = shape.parentId ? shapes.get(shape.parentId) : null;
    if (parent?.type === "board") {
      const out = [];
      if (shape.x < parent.x - TOLERANCE) out.push(`${Math.round(parent.x - shape.x)} px past the left edge`);
      if (shape.y < parent.y - TOLERANCE) out.push(`${Math.round(parent.y - shape.y)} px past the top edge`);
      const right = shape.x + shape.width - (parent.x + parent.width);
      const bottom = shape.y + shape.height - (parent.y + parent.height);
      if (right > TOLERANCE) out.push(`${Math.round(right)} px past the right edge`);
      if (bottom > TOLERANCE) out.push(`${Math.round(bottom)} px past the bottom edge`);
      if (out.length) issues.push(`${name(shape)} sticks out of board "${boardName(parent)}": ${out.join(", ")}`);
    }

    // Text that cannot fit its box.
    if (shape.type === "text" && typeof shape.text === "string") {
      const size = Number.isFinite(shape.fontSize) ? shape.fontSize : DEFAULT_FONT_SIZE;
      const lines = shape.text.split("\n");
      const needWidth = Math.max(...lines.map((line) => line.length)) * size * CHAR_WIDTH;
      const needHeight = lines.length * size * LINE_HEIGHT;
      if (needWidth > shape.width * FIT_TOLERANCE || needHeight > shape.height * FIT_TOLERANCE) {
        issues.push(`text ${name(shape)} needs about ${Math.round(needWidth)}×${Math.round(needHeight)} px at font size ${size} but the box is ${Math.round(shape.width)}×${Math.round(shape.height)} px`);
      }
    }

    // Overlaps with siblings (same parent).
    const flex = parent?.type === "board" && parent.layout;
    for (const other of all) {
      if (other.id === shape.id || (other.parentId || null) !== (shape.parentId || null)) continue;
      const key = [shape.id, other.id].sort().join("|");
      if (reported.has(key)) continue;
      const overlapX = Math.min(shape.x + shape.width, other.x + other.width) - Math.max(shape.x, other.x);
      const overlapY = Math.min(shape.y + shape.height, other.y + other.height) - Math.max(shape.y, other.y);
      if (overlapX <= TOLERANCE || overlapY <= TOLERANCE) continue;
      if (shape.type === "board" && other.type === "board") {
        if (!shape.fresh && !other.fresh) continue;
        reported.add(key);
        const fresh = shape.fresh ? shape : other;
        const against = shape.fresh ? other : shape;
        issues.push(`new board ${name(fresh)} overlaps board ${name(against)} by ${Math.round(overlapX)}×${Math.round(overlapY)} px; move it clear of it`);
        continue;
      }
      if (flex || !parent || parent.type !== "board") continue;
      // A shape sitting wholly on top of a sibling (label on a button, card on a background) is layering, not a clash.
      if (contains(shape, other) || contains(other, shape)) continue;
      reported.add(key);
      issues.push(`${name(shape)} overlaps ${name(other)} by ${Math.round(overlapX)}×${Math.round(overlapY)} px inside "${boardName(parent)}"`);
    }
  }
  return issues.slice(0, MAX_ISSUES);
}

// ---------------------------------------------------------------------------
// Deterministic UI Quality Validator (`validateLayout`) for Penpot MCP
// ---------------------------------------------------------------------------

function parseHexColor(hex) {
  if (typeof hex !== "string") return null;
  const s = hex.trim();
  const m6 = s.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i);
  if (m6) return { r: parseInt(m6[1], 16), g: parseInt(m6[2], 16), b: parseInt(m6[3], 16) };
  const m3 = s.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  if (m3) return { r: parseInt(m3[1] + m3[1], 16), g: parseInt(m3[2] + m3[2], 16), b: parseInt(m3[3] + m3[3], 16) };
  return null;
}

function relativeLuminance({ r, g, b }) {
  const ch = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

export function contrastRatio(hexA, hexB) {
  const a = parseHexColor(hexA);
  const b = parseHexColor(hexB);
  if (!a || !b) return null;
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

function solidFillOf(shape) {
  if (!shape) return null;
  if (Array.isArray(shape.fills)) {
    const solid = shape.fills.find((f) => f && f.type === "solid" && typeof f.color === "string" && (f.opacity ?? 1) >= 0.5);
    if (solid) return solid.color;
  }
  if (typeof shape.fill === "string" && shape.fill.startsWith("#")) return shape.fill;
  return null;
}

function isFullBleedBackground(shape, parent) {
  if (!parent || !shape) return false;
  const parentArea = Math.max(1, parent.width * parent.height);
  const shapeArea = Math.max(0, shape.width * shape.height);
  return shapeArea / parentArea >= 0.9 && contains(parent, shape);
}

/**
 * Deterministic layout & UI quality validation for an entire page or specific board.
 * @param {Array<Record<string, any>>} rawShapes
 * @param {{ boardId?: string, knownAssetIds?: Iterable<string> | null, maxIssues?: number, severities?: string[] }} [options]
 */
export function validateLayout(rawShapes, options = {}) {
  const { boardId = null, knownAssetIds = null, maxIssues = 100, severities = null } = options;
  const knownAssets = knownAssetIds ? new Set(knownAssetIds) : null;
  const severityFilter = Array.isArray(severities) && severities.length ? new Set(severities) : null;

  const list = Array.isArray(rawShapes) ? rawShapes : [];
  const byId = new Map(list.map((s) => [s.id, s]));

  // Scope to target board subtree if boardId specified.
  let shapes = list;
  if (boardId && byId.has(boardId)) {
    const inSubtree = new Set([boardId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of list) {
        if (!inSubtree.has(s.id) && s.parentId && inSubtree.has(s.parentId)) {
          inSubtree.add(s.id);
          changed = true;
        }
      }
    }
    shapes = list.filter((s) => inSubtree.has(s.id));
  }

  const issues = [];
  const push = (issue) => {
    if (severityFilter && !severityFilter.has(issue.severity)) return;
    issues.push(issue);
  };

  const visibleShapes = shapes.filter((s) => s && s.visible !== false);
  const byParent = new Map();
  for (const s of visibleShapes) {
    const key = s.parentId || "__root";
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(s);
  }

  // Per-shape checks
  for (const shape of visibleShapes) {
    const hasGeom = [shape.x, shape.y, shape.width, shape.height].every(Number.isFinite);

    // 1. Zero-sized elements
    if (hasGeom && (shape.width <= 0 || shape.height <= 0)) {
      push({
        type: "ZERO_SIZE",
        severity: "error",
        shapeId: shape.id,
        message: `Shape "${shape.name || shape.id}" has zero or negative size (${shape.width}×${shape.height})`,
        metrics: { width: shape.width, height: shape.height },
      });
    }

    // 2. Invalid parent-child relationship
    if (shape.parentId) {
      const parent = byId.get(shape.parentId);
      if (!parent) {
        push({
          type: "INVALID_PARENT",
          severity: "error",
          shapeId: shape.id,
          message: `Shape "${shape.name || shape.id}" references missing parent "${shape.parentId}"`,
        });
      } else if (parent.type !== "board" && parent.type !== "group") {
        push({
          type: "INVALID_PARENT",
          severity: "error",
          shapeId: shape.id,
          relatedShapeId: parent.id,
          message: `Shape "${shape.name || shape.id}" has non-container parent "${parent.id}" (type: ${parent.type})`,
        });
      }
    }

    // 3. Overflow outside parent board
    const parent = shape.parentId ? byId.get(shape.parentId) : null;
    if (hasGeom && parent?.type === "board" && [parent.x, parent.y, parent.width, parent.height].every(Number.isFinite)) {
      const overflow = {};
      if (shape.x < parent.x - TOLERANCE) overflow.left = Math.round(parent.x - shape.x);
      if (shape.y < parent.y - TOLERANCE) overflow.top = Math.round(parent.y - shape.y);
      const right = shape.x + shape.width - (parent.x + parent.width);
      const bottom = shape.y + shape.height - (parent.y + parent.height);
      if (right > TOLERANCE) overflow.right = Math.round(right);
      if (bottom > TOLERANCE) overflow.bottom = Math.round(bottom);
      if (Object.keys(overflow).length) {
        push({
          type: "BOARD_OVERFLOW",
          severity: "warning",
          shapeId: shape.id,
          relatedShapeId: parent.id,
          message: `Shape "${shape.name || shape.id}" overflows parent board "${parent.name || parent.id}"`,
          metrics: overflow,
        });
      }
    }

    // 4. Text overflow & missing font
    if (shape.type === "text" && typeof shape.text === "string" && hasGeom && shape.width > 0 && shape.height > 0) {
      const size = Number.isFinite(shape.fontSize) ? shape.fontSize : DEFAULT_FONT_SIZE;
      const lines = shape.text.split("\n");
      const neededWidth = Math.round(Math.max(...lines.map((l) => l.length)) * size * CHAR_WIDTH);
      const neededHeight = Math.round(lines.length * size * LINE_HEIGHT);
      if (neededWidth > shape.width * FIT_TOLERANCE || neededHeight > shape.height * FIT_TOLERANCE) {
        push({
          type: "TEXT_OVERFLOW",
          severity: "warning",
          shapeId: shape.id,
          message: `Text "${oneLine(shape.name || shape.text)}" may overflow its box (~${neededWidth}×${neededHeight}px needed vs ${Math.round(shape.width)}×${Math.round(shape.height)}px)`,
          metrics: { neededWidth, neededHeight, actualWidth: Math.round(shape.width), actualHeight: Math.round(shape.height), fontSize: size },
        });
      }
      if (shape.fontFamily === "") {
        push({
          type: "MISSING_FONT",
          severity: "info",
          shapeId: shape.id,
          message: `Text "${shape.name || shape.id}" has an empty fontFamily`,
        });
      }

      // 5. Low color contrast (WCAG 2.1)
      const fg = shape.textColor || solidFillOf(shape);
      if (fg) {
        const siblings = (byParent.get(shape.parentId || "__root") || []).filter((s) => s.id !== shape.id && s.type !== "text");
        const container = siblings
          .filter((s) => [s.x, s.y, s.width, s.height].every(Number.isFinite) && contains(s, shape) && solidFillOf(s))
          .sort((a, b) => (a.width * a.height) - (b.width * b.height))[0];
        const bg = solidFillOf(container) || solidFillOf(parent);
        if (bg) {
          const ratio = contrastRatio(fg, bg);
          const weightNum = Number(shape.fontWeight) || 400;
          const isLargeText = size >= 24 || (size >= 18 && weightNum >= 600);
          const minRatio = isLargeText ? 3.0 : 4.5;
          if (ratio !== null && ratio < minRatio) {
            push({
              type: "LOW_CONTRAST",
              severity: "warning",
              shapeId: shape.id,
              relatedShapeId: container ? container.id : parent?.id,
              message: `Text "${oneLine(shape.name || shape.text)}" has low contrast (${ratio}:1 on ${bg}, WCAG AA requires ${minRatio}:1)`,
              metrics: { ratio, minRatio, textColor: fg, backgroundColor: bg },
            });
          }
        }
      }
    }

    // 6. Missing or broken image assets
    const hasMetaImage = Boolean(shape.imageMeta && shape.imageMeta.imageId);
    const imageFill = Array.isArray(shape.fills) ? shape.fills.find((f) => f && f.type === "image") : null;
    if (hasMetaImage && !imageFill && shape.type === "rect") {
      push({
        type: "MISSING_ASSET",
        severity: "error",
        shapeId: shape.id,
        message: `Image shape "${shape.name || shape.id}" is missing its image fill`,
        metrics: { imageId: shape.imageMeta.imageId },
      });
    } else if (knownAssets && hasMetaImage && !knownAssets.has(shape.imageMeta.imageId)) {
      push({
        type: "MISSING_ASSET",
        severity: "error",
        shapeId: shape.id,
        message: `Image shape "${shape.name || shape.id}" references missing Hub asset "${shape.imageMeta.imageId}"`,
        metrics: { imageId: shape.imageMeta.imageId },
      });
    }

    // 7. Broken component references
    if (shape.component && shape.component.isInstance && !shape.component.componentId) {
      push({
        type: "BROKEN_COMPONENT_REF",
        severity: "warning",
        shapeId: shape.id,
        message: `Component instance "${shape.name || shape.id}" has no valid componentId`,
      });
    }
  }

  // Sibling-group checks (overlaps, duplicates, alignment, spacing, radii)
  for (const [parentKey, group] of byParent.entries()) {
    const parent = parentKey === "__root" ? null : byId.get(parentKey);
    const geomGroup = group.filter((s) => [s.x, s.y, s.width, s.height].every(Number.isFinite) && s.width > 0 && s.height > 0);
    const isFlex = Boolean(parent?.type === "board" && parent.layout);

    // Duplicate layers & unintentional overlaps
    const seenPairs = new Set();
    for (let i = 0; i < geomGroup.length; i += 1) {
      const a = geomGroup[i];
      for (let j = i + 1; j < geomGroup.length; j += 1) {
        const b = geomGroup[j];
        const pairKey = `${a.id}|${b.id}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        // Duplicate layer check
        if (
          a.type === b.type &&
          (a.name || "") === (b.name || "") &&
          Math.abs(a.x - b.x) <= 1 &&
          Math.abs(a.y - b.y) <= 1 &&
          Math.abs(a.width - b.width) <= 1 &&
          Math.abs(a.height - b.height) <= 1 &&
          (a.type !== "text" || a.text === b.text)
        ) {
          push({
            type: "DUPLICATE_LAYER",
            severity: "warning",
            shapeId: b.id,
            relatedShapeId: a.id,
            message: `Shape "${b.name || b.id}" duplicates "${a.name || a.id}" at the exact same bounds (${a.x},${a.y} ${a.width}×${a.height})`,
          });
          continue;
        }

        // Unintentional overlaps
        const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        if (overlapX <= TOLERANCE || overlapY <= TOLERANCE) continue;

        if (a.type === "board" && b.type === "board") {
          push({
            type: "UNINTENTIONAL_OVERLAP",
            severity: "warning",
            shapeId: b.id,
            relatedShapeId: a.id,
            message: `Board "${b.name || b.id}" overlaps board "${a.name || a.id}" by ${Math.round(overlapX)}×${Math.round(overlapY)}px`,
            metrics: { overlapX: Math.round(overlapX), overlapY: Math.round(overlapY) },
          });
          continue;
        }

        if (isFlex || !parent || parent.type !== "board") continue;
        // Exclude intentional layering: one inside another (e.g. text inside button) or full-bleed background.
        if (contains(a, b) || contains(b, a)) continue;
        if (isFullBleedBackground(a, parent) || isFullBleedBackground(b, parent)) continue;

        push({
          type: "UNINTENTIONAL_OVERLAP",
          severity: "warning",
          shapeId: a.id,
          relatedShapeId: b.id,
          message: `"${a.name || a.id}" overlaps "${b.name || b.id}" by ${Math.round(overlapX)}×${Math.round(overlapY)}px inside "${parent.name || parent.id}"`,
          metrics: { overlapX: Math.round(overlapX), overlapY: Math.round(overlapY) },
        });
      }
    }

    // Near-miss alignment & inconsistent spacing (inside non-flex boards)
    if (!isFlex && parent?.type === "board" && geomGroup.length >= 2) {
      const nonBg = geomGroup.filter((s) => !isFullBleedBackground(s, parent));
      // Near-miss left-edge alignment (1..3px off)
      const byY = [...nonBg].sort((a, b) => a.y - b.y || a.x - b.x);
      for (let i = 0; i < byY.length - 1; i += 1) {
        const a = byY[i];
        const b = byY[i + 1];
        const dx = Math.abs(a.x - b.x);
        if (dx >= 1 && dx <= 3 && !contains(a, b) && !contains(b, a) && b.y >= a.y + a.height - TOLERANCE) {
          push({
            type: "MISALIGNED_ELEMENTS",
            severity: "info",
            shapeId: b.id,
            relatedShapeId: a.id,
            message: `"${b.name || b.id}" left edge (${b.x}px) is ${dx}px off from "${a.name || a.id}" (${a.x}px)`,
            metrics: { deltaX: dx },
          });
        }
      }

      // Inconsistent vertical stack spacing (≥ 3 vertically stacked, non-overlapping aligned elements)
      if (byY.length >= 3) {
        const stack = byY.filter((s, idx) => idx === 0 || (Math.abs(s.x - byY[0].x) <= 4 && s.y >= byY[idx - 1].y + byY[idx - 1].height - 1));
        if (stack.length >= 3) {
          const gaps = [];
          for (let i = 0; i < stack.length - 1; i += 1) {
            gaps.push({ gap: Math.round(stack[i + 1].y - (stack[i].y + stack[i].height)), shape: stack[i + 1] });
          }
          const sortedGaps = [...gaps.map((g) => g.gap)].sort((a, b) => a - b);
          const median = sortedGaps[Math.floor(sortedGaps.length / 2)];
          for (const item of gaps) {
            const diff = Math.abs(item.gap - median);
            if (diff >= 1 && diff <= 4 && item.gap >= 0) {
              push({
                type: "INCONSISTENT_SPACING",
                severity: "info",
                shapeId: item.shape.id,
                message: `Vertical gap before "${item.shape.name || item.shape.id}" is ${item.gap}px (siblings median is ${median}px)`,
                metrics: { gap: item.gap, medianGap: median },
              });
            }
          }
        }
      }

      // Inconsistent corner radii among similar rects
      const roundedRects = nonBg.filter((s) => s.type === "rect" && Number.isFinite(s.radius) && s.radius > 0);
      if (roundedRects.length >= 2) {
        const radii = [...new Set(roundedRects.map((r) => r.radius))].sort((a, b) => a - b);
        for (let i = 0; i < radii.length - 1; i += 1) {
          if (radii[i + 1] - radii[i] >= 1 && radii[i + 1] - radii[i] <= 2) {
            const offender = roundedRects.find((r) => r.radius === radii[i + 1]);
            push({
              type: "INCONSISTENT_RADIUS",
              severity: "info",
              shapeId: offender.id,
              message: `Corner radius ${radii[i + 1]}px on "${offender.name || offender.id}" is nearly identical to sibling radius ${radii[i]}px`,
              metrics: { radius: radii[i + 1], siblingRadius: radii[i] },
            });
            break;
          }
        }
      }
    }
  }

  const capped = issues.slice(0, Math.max(1, maxIssues));
  const errorCount = capped.filter((i) => i.severity === "error").length;
  const warningCount = capped.filter((i) => i.severity === "warning").length;
  const infoCount = capped.filter((i) => i.severity === "info").length;

  return {
    summary: {
      totalShapes: visibleShapes.length,
      totalIssues: issues.length,
      errorCount,
      warningCount,
      infoCount,
      truncated: issues.length > capped.length,
    },
    issues: capped,
  };
}

function contains(outer, inner) {
  return inner.x >= outer.x - TOLERANCE && inner.y >= outer.y - TOLERANCE
    && inner.x + inner.width <= outer.x + outer.width + TOLERANCE && inner.y + inner.height <= outer.y + outer.height + TOLERANCE;
}

function oneLine(text) {
  const line = String(text).replace(/\s+/g, " ").trim();
  return line.length > 40 ? `${line.slice(0, 37)}...` : line;
}
