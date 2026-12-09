// 2D affine matrix & geometry helpers for mapping Figma local transforms to Penpot 2.19.5
// world-space shape fields: x, y, width, height, selrect, points, transform, transformInverse, rotation.

export const IDENTITY_AFFINE = Object.freeze({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });

/** Converts Figma's { m00, m01, m02, m10, m11, m12 } into standard SVG/Penpot { a, b, c, d, e, f }. */
export function figmaTransformToAffine(t) {
  if (!t) return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  return {
    a: finite(t.m00, 1),
    b: finite(t.m10, 0),
    c: finite(t.m01, 0),
    d: finite(t.m11, 1),
    e: finite(t.m02, 0),
    f: finite(t.m12, 0),
  };
}

export function finite(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function roundNum(v, precision = 4) {
  const n = finite(v, 0);
  const f = 10 ** precision;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

/** Composes parent * child affine matrices. */
export function multiplyAffine(p, q) {
  return {
    a: p.a * q.a + p.c * q.b,
    b: p.b * q.a + p.d * q.b,
    c: p.a * q.c + p.c * q.d,
    d: p.b * q.c + p.d * q.d,
    e: p.a * q.e + p.c * q.f + p.e,
    f: p.b * q.e + p.d * q.f + p.f,
  };
}

export function invertAffine(m) {
  const det = m.a * m.d - m.b * m.c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-10) {
    return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  }
  const inv = 1 / det;
  return {
    a: m.d * inv,
    b: -m.b * inv,
    c: -m.c * inv,
    d: m.a * inv,
    e: (m.c * m.f - m.d * m.e) * inv,
    f: (m.b * m.e - m.a * m.f) * inv,
  };
}

export function applyAffine(m, x, y) {
  return {
    x: m.a * x + m.c * y + m.e,
    y: m.b * x + m.d * y + m.f,
  };
}

/**
 * Computes Penpot shape geometry fields from Figma's composed world matrix and local size.
 * Penpot stores `selrect` as the unrotated bounding box centered at the transformed shape's center,
 * `points` as the 4 transformed corners, and `transform`/`transformInverse` as the rotation/flip
 * matrix around that center.
 */
export function computePenpotGeometry(worldMatrix, rawWidth, rawHeight) {
  const width = Math.max(0.01, finite(rawWidth, 0.01));
  const height = Math.max(0.01, finite(rawHeight, 0.01));

  // Scale embedded in the matrix (e.g. flipped or scaled parent/instance)
  const scaleX = Math.hypot(worldMatrix.a, worldMatrix.b) || 1;
  const scaleY = Math.hypot(worldMatrix.c, worldMatrix.d) || 1;
  const det = worldMatrix.a * worldMatrix.d - worldMatrix.b * worldMatrix.c;
  const flipX = det < 0 ? true : null;

  const w = Math.max(0.01, width * scaleX);
  const h = Math.max(0.01, height * scaleY);

  // 4 transformed corners in page world space
  const p0 = applyAffine(worldMatrix, 0, 0);
  const p1 = applyAffine(worldMatrix, width, 0);
  const p2 = applyAffine(worldMatrix, width, height);
  const p3 = applyAffine(worldMatrix, 0, height);

  const cx = (p0.x + p2.x) / 2;
  const cy = (p0.y + p2.y) / 2;

  const x = cx - w / 2;
  const y = cy - h / 2;

  let rad = Math.atan2(worldMatrix.b, worldMatrix.a);
  let deg = (rad * 180) / Math.PI;
  if (Math.abs(deg) < 1e-3 || Math.abs(Math.abs(deg) - 360) < 1e-3) {
    deg = 0;
    rad = 0;
  } else {
    deg = ((deg % 360) + 360) % 360;
  }

  let transform;
  let transformInverse;
  if (deg === 0 && !flipX) {
    transform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    transformInverse = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  } else {
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const sx = flipX ? -1 : 1;
    // Rotation (+ optional X flip) around (cx, cy)
    const a = cos * sx;
    const b = sin * sx;
    const c = -sin;
    const d = cos;
    const e = cx - (a * cx + c * cy);
    const f = cy - (b * cx + d * cy);
    transform = {
      a: roundNum(a, 6),
      b: roundNum(b, 6),
      c: roundNum(c, 6),
      d: roundNum(d, 6),
      e: roundNum(e, 4),
      f: roundNum(f, 4),
    };
    const inv = invertAffine(transform);
    transformInverse = {
      a: roundNum(inv.a, 6),
      b: roundNum(inv.b, 6),
      c: roundNum(inv.c, 6),
      d: roundNum(inv.d, 6),
      e: roundNum(inv.e, 4),
      f: roundNum(inv.f, 4),
    };
  }

  const rx = roundNum(x);
  const ry = roundNum(y);
  const rw = roundNum(w);
  const rh = roundNum(h);

  const selrect = {
    x: rx,
    y: ry,
    width: rw,
    height: rh,
    x1: rx,
    y1: ry,
    x2: roundNum(rx + rw),
    y2: roundNum(ry + rh),
  };

  const points = [
    { x: roundNum(p0.x), y: roundNum(p0.y) },
    { x: roundNum(p1.x), y: roundNum(p1.y) },
    { x: roundNum(p2.x), y: roundNum(p2.y) },
    { x: roundNum(p3.x), y: roundNum(p3.y) },
  ];

  return {
    x: rx,
    y: ry,
    width: rw,
    height: rh,
    rotation: roundNum(deg, 2),
    selrect,
    points,
    transform,
    transformInverse,
    flipX,
    flipY: null,
  };
}

/** Transforms local Penpot path commands into page world space and computes exact path selrect/points. */
export function transformPathCommands(commands, worldMatrix) {
  const transformed = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const track = (pt) => {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  };

  for (const seg of commands) {
    if (seg.command === "close-path") {
      transformed.push({ command: "close-path", params: {} });
    } else if (seg.command === "move-to" || seg.command === "line-to") {
      const p = applyAffine(worldMatrix, seg.params.x, seg.params.y);
      const rx = roundNum(p.x);
      const ry = roundNum(p.y);
      track({ x: rx, y: ry });
      transformed.push({ command: seg.command, params: { x: rx, y: ry } });
    } else if (seg.command === "curve-to") {
      const c1 = applyAffine(worldMatrix, seg.params.c1x, seg.params.c1y);
      const c2 = applyAffine(worldMatrix, seg.params.c2x, seg.params.c2y);
      const p = applyAffine(worldMatrix, seg.params.x, seg.params.y);
      const rc1x = roundNum(c1.x), rc1y = roundNum(c1.y);
      const rc2x = roundNum(c2.x), rc2y = roundNum(c2.y);
      const rx = roundNum(p.x), ry = roundNum(p.y);
      track({ x: rc1x, y: rc1y });
      track({ x: rc2x, y: rc2y });
      track({ x: rx, y: ry });
      transformed.push({
        command: "curve-to",
        params: { c1x: rc1x, c1y: rc1y, c2x: rc2x, c2y: rc2y, x: rx, y: ry },
      });
    }
  }

  let bounds = null;
  if (Number.isFinite(minX) && Number.isFinite(minY)) {
    const width = Math.max(0.01, roundNum(maxX - minX));
    const height = Math.max(0.01, roundNum(maxY - minY));
    const x = roundNum(minX);
    const y = roundNum(minY);
    bounds = {
      x,
      y,
      width,
      height,
      rotation: 0,
      selrect: { x, y, width, height, x1: x, y1: y, x2: roundNum(x + width), y2: roundNum(y + height) },
      points: [
        { x, y },
        { x: roundNum(x + width), y },
        { x: roundNum(x + width), y: roundNum(y + height) },
        { x, y: roundNum(y + height) },
      ],
      transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      transformInverse: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      flipX: null,
      flipY: null,
    };
  }

  return { commands: transformed, bounds };
}

/**
 * Converts Figma paint.transform (mapping shape UV [0..1] -> gradient space) into
 * Penpot normalized gradient endpoints { startX, startY, endX, endY, width }.
 */
export function figmaGradientEndpoints(paint) {
  const isRadial = paint?.type === "GRADIENT_RADIAL" || paint?.type === "GRADIENT_DIAMOND";
  const m = figmaTransformToAffine(paint?.transform);
  // Figma stores the inverse transform (shape space -> gradient space).
  const inv = invertAffine(m);
  if (isRadial) {
    const center = applyAffine(inv, 0.5, 0.5);
    const edge = applyAffine(inv, 1, 0.5);
    const side = applyAffine(inv, 0.5, 1);
    const rx = Math.hypot(edge.x - center.x, edge.y - center.y) || 0.5;
    const ry = Math.hypot(side.x - center.x, side.y - center.y) || rx;
    return {
      type: "radial",
      startX: roundNum(center.x, 4),
      startY: roundNum(center.y, 4),
      endX: roundNum(edge.x, 4),
      endY: roundNum(edge.y, 4),
      width: roundNum(Math.max(0.01, ry / rx), 4),
    };
  }
  // Linear gradient in Figma runs from (0, 0.5) to (1, 0.5) in gradient space
  const start = applyAffine(inv, 0, 0.5);
  const end = applyAffine(inv, 1, 0.5);
  return {
    type: "linear",
    startX: roundNum(start.x, 4),
    startY: roundNum(start.y, 4),
    endX: roundNum(end.x, 4),
    endY: roundNum(end.y, 4),
    width: 1,
  };
}
