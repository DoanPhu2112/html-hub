// Binary decoders for Figma geometry blobs:
// 1) commandsBlob (used by fillGeometry / strokeGeometry) -> Penpot path commands
// 2) vectorNetworkBlob (used by vectorData) -> vertices, segments, regions -> Penpot path commands

const CMD_CLOSE = 0;
const CMD_MOVE_TO = 1;
const CMD_LINE_TO = 2;
const CMD_QUAD_TO = 3;
const CMD_CUBIC_TO = 4;

/**
 * Decodes Figma's binary `commandsBlob` into an array of Penpot-compatible path commands:
 * `{ command: "move-to" | "line-to" | "curve-to" | "close-path", params: {...} }`.
 * Quadratic Bezier curves are promoted cleanly to exact cubic Bezier curves for Penpot.
 */
export function decodeCommandsBlob(blobBytes) {
  if (!blobBytes || !blobBytes.length) return [];
  const bytes = blobBytes instanceof Uint8Array ? blobBytes : new Uint8Array(blobBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const commands = [];
  let offset = 0;
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;

  while (offset < bytes.length) {
    const cmd = bytes[offset++];
    if (cmd === CMD_CLOSE) {
      commands.push({ command: "close-path", params: {} });
      curX = startX;
      curY = startY;
    } else if (cmd === CMD_MOVE_TO) {
      if (offset + 8 > bytes.length) break;
      const x = view.getFloat32(offset, true);
      const y = view.getFloat32(offset + 4, true);
      offset += 8;
      commands.push({ command: "move-to", params: { x, y } });
      curX = x;
      curY = y;
      startX = x;
      startY = y;
    } else if (cmd === CMD_LINE_TO) {
      if (offset + 8 > bytes.length) break;
      const x = view.getFloat32(offset, true);
      const y = view.getFloat32(offset + 4, true);
      offset += 8;
      commands.push({ command: "line-to", params: { x, y } });
      curX = x;
      curY = y;
    } else if (cmd === CMD_QUAD_TO) {
      if (offset + 16 > bytes.length) break;
      const qx = view.getFloat32(offset, true);
      const qy = view.getFloat32(offset + 4, true);
      const x = view.getFloat32(offset + 8, true);
      const y = view.getFloat32(offset + 12, true);
      offset += 16;
      // Exact quadratic -> cubic Bezier elevation
      const c1x = curX + (2 / 3) * (qx - curX);
      const c1y = curY + (2 / 3) * (qy - curY);
      const c2x = x + (2 / 3) * (qx - x);
      const c2y = y + (2 / 3) * (qy - y);
      commands.push({ command: "curve-to", params: { c1x, c1y, c2x, c2y, x, y } });
      curX = x;
      curY = y;
    } else if (cmd === CMD_CUBIC_TO) {
      if (offset + 24 > bytes.length) break;
      const c1x = view.getFloat32(offset, true);
      const c1y = view.getFloat32(offset + 4, true);
      const c2x = view.getFloat32(offset + 8, true);
      const c2y = view.getFloat32(offset + 12, true);
      const x = view.getFloat32(offset + 16, true);
      const y = view.getFloat32(offset + 20, true);
      offset += 24;
      commands.push({ command: "curve-to", params: { c1x, c1y, c2x, c2y, x, y } });
      curX = x;
      curY = y;
    } else {
      // Unknown opcode — bail safely rather than looping forever
      break;
    }
  }

  return commands;
}

/**
 * Decodes Figma's binary `vectorNetworkBlob`:
 * Header: uint32 vertexCount, uint32 segmentCount, uint32 regionCount
 * Vertex (12 bytes): uint32 styleID, float32 x, float32 y
 * Segment (28 bytes): uint32 styleID, uint32 startVertex, float32 startDx, float32 startDy,
 *                     uint32 endVertex, float32 endDx, float32 endDy
 * Region: uint32 styleAndWinding, uint32 loopCount, then per loop: uint32 segCount + segCount * uint32
 */
export function decodeVectorNetworkBlob(blobBytes) {
  if (!blobBytes || blobBytes.length < 12) {
    return { vertices: [], segments: [], regions: [] };
  }
  const bytes = blobBytes instanceof Uint8Array ? blobBytes : new Uint8Array(blobBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;

  const vertexCount = view.getUint32(offset, true); offset += 4;
  const segmentCount = view.getUint32(offset, true); offset += 4;
  const regionCount = view.getUint32(offset, true); offset += 4;

  // Sanity guard against malformed headers
  if (vertexCount > 500_000 || segmentCount > 500_000 || regionCount > 100_000) {
    return { vertices: [], segments: [], regions: [] };
  }

  const vertices = [];
  for (let i = 0; i < vertexCount && offset + 12 <= bytes.length; i++) {
    const styleId = view.getUint32(offset, true);
    const x = view.getFloat32(offset + 4, true);
    const y = view.getFloat32(offset + 8, true);
    offset += 12;
    vertices.push({ styleId, x, y });
  }

  const segments = [];
  for (let i = 0; i < segmentCount && offset + 28 <= bytes.length; i++) {
    const styleId = view.getUint32(offset, true);
    const start = view.getUint32(offset + 4, true);
    const startDx = view.getFloat32(offset + 8, true);
    const startDy = view.getFloat32(offset + 12, true);
    const end = view.getUint32(offset + 16, true);
    const endDx = view.getFloat32(offset + 20, true);
    const endDy = view.getFloat32(offset + 24, true);
    offset += 28;
    segments.push({ styleId, start, startDx, startDy, end, endDx, endDy });
  }

  const regions = [];
  for (let i = 0; i < regionCount && offset + 8 <= bytes.length; i++) {
    const styleAndWinding = view.getUint32(offset, true);
    const loopCount = view.getUint32(offset + 4, true);
    offset += 8;
    const windingRule = (styleAndWinding & 1) ? "NONZERO" : "EVENODD";
    const styleId = styleAndWinding >>> 1;
    const loops = [];
    for (let l = 0; l < loopCount && offset + 4 <= bytes.length; l++) {
      const segCount = view.getUint32(offset, true);
      offset += 4;
      const segIndices = [];
      for (let s = 0; s < segCount && offset + 4 <= bytes.length; s++) {
        segIndices.push(view.getUint32(offset, true));
        offset += 4;
      }
      loops.push(segIndices);
    }
    regions.push({ styleId, windingRule, loops });
  }

  return { vertices, segments, regions };
}

function appendSegment(commands, vertices, seg, reverse) {
  const vStart = vertices[reverse ? seg.end : seg.start];
  const vEnd = vertices[reverse ? seg.start : seg.end];
  if (!vStart || !vEnd) return;
  const t1x = reverse ? seg.endDx : seg.startDx;
  const t1y = reverse ? seg.endDy : seg.startDy;
  const t2x = reverse ? seg.startDx : seg.endDx;
  const t2y = reverse ? seg.startDy : seg.endDy;
  const isLinear = t1x === 0 && t1y === 0 && t2x === 0 && t2y === 0;
  if (isLinear) {
    commands.push({ command: "line-to", params: { x: vEnd.x, y: vEnd.y } });
  } else {
    commands.push({
      command: "curve-to",
      params: {
        c1x: vStart.x + t1x,
        c1y: vStart.y + t1y,
        c2x: vEnd.x + t2x,
        c2y: vEnd.y + t2y,
        x: vEnd.x,
        y: vEnd.y,
      },
    });
  }
}

/** Converts a decoded Figma vector network into Penpot path commands. */
export function vectorNetworkToCommands(network) {
  const { vertices, segments, regions } = network || {};
  if (!vertices?.length || !segments?.length) return [];
  const commands = [];
  const usedSegments = new Set();

  // 1) Closed region loops first
  for (const region of regions || []) {
    for (const loop of region.loops || []) {
      if (!loop.length) continue;
      let curVertex = null;
      for (let i = 0; i < loop.length; i++) {
        const segIdx = loop[i];
        const seg = segments[segIdx];
        if (!seg) continue;
        usedSegments.add(segIdx);

        if (i === 0) {
          // Decide initial direction by checking which endpoint connects to loop[1]
          let reverse = false;
          if (loop.length > 1) {
            const nextSeg = segments[loop[1]];
            if (nextSeg && (seg.start === nextSeg.start || seg.start === nextSeg.end) && !(seg.end === nextSeg.start || seg.end === nextSeg.end)) {
              reverse = true;
            }
          }
          const startIdx = reverse ? seg.end : seg.start;
          const endIdx = reverse ? seg.start : seg.end;
          const v0 = vertices[startIdx];
          if (!v0) continue;
          commands.push({ command: "move-to", params: { x: v0.x, y: v0.y } });
          appendSegment(commands, vertices, seg, reverse);
          curVertex = endIdx;
        } else {
          const reverse = seg.end === curVertex && seg.start !== curVertex;
          const startIdx = reverse ? seg.end : seg.start;
          if (startIdx !== curVertex) {
            const vStart = vertices[startIdx];
            if (vStart) commands.push({ command: "move-to", params: { x: vStart.x, y: vStart.y } });
          }
          appendSegment(commands, vertices, seg, reverse);
          curVertex = reverse ? seg.start : seg.end;
        }
      }
      commands.push({ command: "close-path", params: {} });
    }
  }

  // 2) Remaining open stroke segments (e.g. lines, open icons)
  let prevVertex = -1;
  for (let i = 0; i < segments.length; i++) {
    if (usedSegments.has(i)) continue;
    const seg = segments[i];
    const vStart = vertices[seg.start];
    if (!vStart) continue;
    if (prevVertex !== seg.start) {
      commands.push({ command: "move-to", params: { x: vStart.x, y: vStart.y } });
    }
    appendSegment(commands, vertices, seg, false);
    prevVertex = seg.end;
  }

  return commands;
}

/**
 * Generates an SVG/Penpot path for a Figma ELLIPSE with partial `arcData`
 * (`startingAngle`, `endingAngle`, `innerRadius`).
 */
export function ellipseArcToCommands(width, height, arcData) {
  const rx = Math.max(0.5, width / 2);
  const ry = Math.max(0.5, height / 2);
  const cx = rx;
  const cy = ry;
  const start = Number(arcData?.startingAngle || 0);
  const end = Number(arcData?.endingAngle ?? Math.PI * 2);
  const innerRatio = Math.max(0, Math.min(0.999, Number(arcData?.innerRadius || 0)));
  let sweep = end - start;
  if (Math.abs(sweep) < 1e-5) return [];
  const fullCircle = Math.abs(sweep) >= Math.PI * 2 - 1e-4;
  if (fullCircle) sweep = Math.PI * 2;

  const commands = [];
  const addArc = (radiusX, radiusY, a0, a1, moveFirst) => {
    const total = a1 - a0;
    const steps = Math.max(1, Math.ceil(Math.abs(total) / (Math.PI / 2)));
    const dt = total / steps;
    const k = (4 / 3) * Math.tan(dt / 4);
    for (let i = 0; i < steps; i++) {
      const t0 = a0 + i * dt;
      const t1 = t0 + dt;
      const cos0 = Math.cos(t0), sin0 = Math.sin(t0);
      const cos1 = Math.cos(t1), sin1 = Math.sin(t1);
      const x0 = cx + radiusX * cos0;
      const y0 = cy + radiusY * sin0;
      if (i === 0) {
        commands.push({ command: moveFirst ? "move-to" : "line-to", params: { x: x0, y: y0 } });
      }
      commands.push({
        command: "curve-to",
        params: {
          c1x: x0 - k * radiusX * sin0,
          c1y: y0 + k * radiusY * cos0,
          c2x: cx + radiusX * cos1 + k * radiusX * sin1,
          c2y: cy + radiusY * sin1 - k * radiusY * cos1,
          x: cx + radiusX * cos1,
          y: cy + radiusY * sin1,
        },
      });
    }
  };

  addArc(rx, ry, start, start + sweep, true);
  if (innerRatio > 0) {
    if (fullCircle) {
      commands.push({ command: "close-path", params: {} });
      addArc(rx * innerRatio, ry * innerRatio, start + sweep, start, true);
      commands.push({ command: "close-path", params: {} });
    } else {
      addArc(rx * innerRatio, ry * innerRatio, start + sweep, start, false);
      commands.push({ command: "close-path", params: {} });
    }
  } else {
    if (!fullCircle) commands.push({ command: "line-to", params: { x: cx, y: cy } });
    commands.push({ command: "close-path", params: {} });
  }
  return commands;
}
