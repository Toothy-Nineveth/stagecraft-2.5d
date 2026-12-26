// heckbert 1989 unit-square->quad homography math, do not touch unless you hate yourself
// corners: [TL(0,0), TR(1,0), BR(1,1), BL(0,1)]

const EPS = 1e-8;

export function isQuadConvex(corners) {
  if (!Array.isArray(corners) || corners.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    const c = corners[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < EPS) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

export function computeUnitSquareToQuad(corners) {
  if (!Array.isArray(corners) || corners.length !== 4) return null;
  const [p0, p1, p2, p3] = corners;

  const x0 = p0.x, y0 = p0.y;
  const x1 = p1.x, y1 = p1.y;
  const x2 = p2.x, y2 = p2.y;
  const x3 = p3.x, y3 = p3.y;

  const dx1 = x1 - x2, dx2 = x3 - x2;
  const sx = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2;
  const sy = y0 - y1 + y2 - y3;

  const H = new Float64Array(9);

  // parallelogram fast-path so we don't divide by zero lmao
  if (Math.abs(sx) < EPS && Math.abs(sy) < EPS) {
    H[0] = x1 - x0; H[1] = x3 - x0; H[2] = x0;
    H[3] = y1 - y0; H[4] = y3 - y0; H[5] = y0;
    H[6] = 0;       H[7] = 0;       H[8] = 1;
    return H;
  }

  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < EPS) return null;

  const g = (sx * dy2 - dx2 * sy) / det;
  const h = (dx1 * sy - sx * dy1) / det;

  H[0] = x1 - x0 + g * x1; H[1] = x3 - x0 + h * x3; H[2] = x0;
  H[3] = y1 - y0 + g * y1; H[4] = y3 - y0 + h * y3; H[5] = y0;
  H[6] = g;                H[7] = h;                H[8] = 1;
  return H;
}

export function invertMatrix3(m) {
  if (!m || m.length !== 9) return null;
  const [a, b, c, d, e, f, g, h, i] = m;

  const c00 = e * i - f * h, c01 = c * h - b * i, c02 = b * f - c * e;
  const c10 = f * g - d * i, c11 = a * i - c * g, c12 = c * d - a * f;
  const c20 = d * h - e * g, c21 = b * g - a * h, c22 = a * e - b * d;

  const det = a * c00 + b * c10 + c * c20;
  if (Math.abs(det) < 1e-12) return null;

  const invDet = 1 / det;
  const inv = new Float64Array(9);
  inv[0] = c00 * invDet; inv[1] = c01 * invDet; inv[2] = c02 * invDet;
  inv[3] = c10 * invDet; inv[4] = c11 * invDet; inv[5] = c12 * invDet;
  inv[6] = c20 * invDet; inv[7] = c21 * invDet; inv[8] = c22 * invDet;
  return inv;
}

export function applyHomography(M, x, y) {
  const w = M[6] * x + M[7] * y + M[8];
  if (Math.abs(w) < EPS) return { x: NaN, y: NaN, w, valid: false };
  return {
    x: (M[0] * x + M[1] * y + M[2]) / w,
    y: (M[3] * x + M[4] * y + M[5]) / w,
    w,
    valid: true
  };
}

export function intersectLines2D(a1, a2, b1, b2) {
  const l1x = a1.y - a2.y, l1y = a2.x - a1.x, l1z = a1.x * a2.y - a2.x * a1.y;
  const l2x = b1.y - b2.y, l2y = b2.x - b1.x, l2z = b1.x * b2.y - b2.x * b1.y;
  const w = l1x * l2y - l1y * l2x;
  if (Math.abs(w) < 1e-6) return { x: NaN, y: NaN, finite: false };
  return {
    x: (l1y * l2z - l1z * l2y) / w,
    y: (l1z * l2x - l1x * l2z) / w,
    finite: true
  };
}

export class ProjectivePlane {
  constructor(planeData, gridSize = 100) {
    this.data = planeData;
    this.id = planeData.id;
    this.gridSize = Math.max(10, Number(gridSize) || 100);
    this.corners = planeData.corners.map((c) => ({ x: Number(c.x), y: Number(c.y) }));
    this.convex = isQuadConvex(this.corners);

    this.H = computeUnitSquareToQuad(this.corners);
    this.HInv = this.H ? invertMatrix3(this.H) : null;
    this.valid = Boolean(this.H && this.HInv && this.convex);

    const [tl, tr, br, bl] = this.corners;
    this.depthVanishingPoint = intersectLines2D(tl, bl, tr, br);
    this.lateralVanishingPoint = intersectLines2D(tl, tr, bl, br);

    if (this.depthVanishingPoint.finite && this.lateralVanishingPoint.finite) {
      this.horizonY = (this.depthVanishingPoint.y + this.lateralVanishingPoint.y) * 0.5;
    } else if (this.depthVanishingPoint.finite) {
      this.horizonY = this.depthVanishingPoint.y;
    } else {
      this.horizonY = Math.min(tl.y, tr.y) - 120;
    }
  }

  uvToCanvas(u, v) {
    if (!this.H) return { x: 0, y: 0, w: 1, valid: false };
    return applyHomography(this.H, u, v);
  }

  canvasToUV(x, y) {
    if (!this.HInv) return { u: 0.5, v: 0.5, w: 1, valid: false, inside: false };
    const res = applyHomography(this.HInv, x, y);
    if (!res.valid) return { u: 0.5, v: 0.5, w: 0, valid: false, inside: false };
    const u = res.x, v = res.y;
    return {
      u,
      v,
      w: res.w,
      valid: true,
      inside: u >= -1e-4 && u <= 1 + 1e-4 && v >= -1e-4 && v <= 1 + 1e-4
    };
  }

  // analytical jacobian gives true perspective foreshortening anywhere on the quad
  getLocalPixelsPerSquare(u, v) {
    if (!this.H) return this.gridSize;
    const H = this.H;
    const w = H[6] * u + H[7] * v + H[8];
    // past the horizon -> clamp or sprites go nuclear
    if (w <= 0.05) return this.gridSize * (this.data.minScale ?? 0.14);

    const X = H[0] * u + H[1] * v + H[2];
    const Y = H[3] * u + H[4] * v + H[5];
    const invW2 = 1 / (w * w);
    const pxPerUnitU = Math.hypot((H[0] * w - H[6] * X) * invW2, (H[3] * w - H[6] * Y) * invW2);
    return pxPerUnitU / Math.max(0.5, Number(this.data.worldWidth) || 10);
  }

  getScaleAtUV(u, v) {
    const raw = (this.getLocalPixelsPerSquare(u, v) / this.gridSize) * (Number(this.data.referenceScale) || 1.0);
    return Math.min(Number(this.data.maxScale) || 3.5, Math.max(Number(this.data.minScale) || 0.14, raw));
  }

  getFloorElevationAtUV(u, v) {
    const base = Number(this.data.baseElevation) || 0;
    const end = this.data.slopeEndElevation !== undefined ? Number(this.data.slopeEndElevation) : base;
    if (Math.abs(end - base) < 1e-5) return base;
    const t = Math.min(1, Math.max(0, this.data.slopeAxis === "u" ? u : (1 - v)));
    return base + (end - base) * t;
  }

  // 0 = right in camera's face, 1 = vanishing point
  getNormalizedDepth(_u, v) {
    return Math.min(1, Math.max(0, 1 - Math.min(1.35, Math.max(-0.35, v))));
  }

  distanceInSquares(u1, v1, u2, v2) {
    const w = Math.max(0.5, Number(this.data.worldWidth) || 10);
    const h = Math.max(0.5, Number(this.data.worldHeight) || 12);
    return Math.hypot((u2 - u1) * w, (v2 - v1) * h);
  }

  distanceOutsideUV(u, v) {
    const dx = u < 0 ? -u : (u > 1 ? u - 1 : 0);
    const dy = v < 0 ? -v : (v > 1 ? v - 1 : 0);
    return Math.hypot(dx, dy);
  }

  elevationToLiftPixels(elevationDelta, scale) {
    return elevationDelta * (Number(this.data.pixelsPerElevation) || 16) * scale;
  }
}
