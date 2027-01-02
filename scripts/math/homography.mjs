// Projective 3x3 homography (Heckbert 1989) mapping calibration square [TL, TR, BR, BL] onto an infinite ground plane.
const EPS = 1e-8;
const VISUAL_SCALE_REF_SQUARES = 8;

export function warpDepthV(v, depthCurve = 1.0) {
  const g = Math.min(4.0, Math.max(0.2, Number(depthCurve) || 1.0));
  if (Math.abs(g - 1.0) < 1e-4) return v;
  return v / g;
}

export function unwarpDepthV(vq, depthCurve = 1.0) {
  const g = Math.min(4.0, Math.max(0.2, Number(depthCurve) || 1.0));
  if (Math.abs(g - 1.0) < 1e-4) return vq;
  return vq * g;
}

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

export function clipPolygonByHalfPlane(poly, nx, ny, d0, minDist = 0) {
  if (!poly?.length) return [];
  const out = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const da = nx * a.x + ny * a.y + d0 - minDist;
    const db = nx * b.x + ny * b.y + d0 - minDist;
    const aIn = da >= -1e-6;
    const bIn = db >= -1e-6;
    if (aIn) out.push(a);
    if (aIn !== bIn) {
      const t = da / (da - db);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return out;
}

export function clipInfiniteLineToConvexPolygon(p1, p2, poly) {
  if (!poly || poly.length < 3) return null;
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  if (Math.hypot(dx, dy) < 1e-6) return null;

  const hits = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const denom = dx * ey - dy * ex;
    if (Math.abs(denom) < 1e-8) continue;
    const t = ((a.x - p1.x) * ey - (a.y - p1.y) * ex) / denom;
    const s = ((a.x - p1.x) * dy - (a.y - p1.y) * dx) / denom;
    if (s >= -1e-5 && s <= 1 + 1e-5) {
      hits.push({ t, x: p1.x + dx * t, y: p1.y + dy * t });
    }
  }

  if (hits.length < 2) return null;
  hits.sort((a, b) => a.t - b.t);
  const first = hits[0];
  const last = hits[hits.length - 1];
  if (Math.hypot(last.x - first.x, last.y - first.y) < 0.5) return null;
  return [first, last];
}

export class ProjectivePlane {
  constructor(planeData, gridSize = 100) {
    this.data = planeData;
    this.id = planeData.id;
    this.gridSize = Math.max(10, Number(gridSize) || 100);
    this.depthCurve = Math.min(4.0, Math.max(0.2, Number(planeData.depthCurve) || 1.0));
    const rawDeform = planeData.perspectiveDeform;
    this.perspectiveDeform = rawDeform === undefined || rawDeform === null
      ? 1.0
      : Math.min(2.5, Math.max(0.0, Number(rawDeform)));
    this.horizonMarginPx = Math.min(240, Math.max(4, Number(planeData.horizonMarginPx) || 28));
    this.unbounded = planeData.unbounded !== false;
    this.corners = planeData.corners.map((c) => ({ x: Number(c.x), y: Number(c.y) }));
    this.convex = isQuadConvex(this.corners);

    this.H = computeUnitSquareToQuad(this.corners);
    this.HInv = this.H ? invertMatrix3(this.H) : null;
    this.valid = Boolean(this.H && this.HInv && this.convex);

    const [tl, tr, br, bl] = this.corners;
    this.depthVanishingPoint = intersectLines2D(tl, bl, tr, br);
    this.lateralVanishingPoint = intersectLines2D(tl, tr, bl, br);

    this._centerCanvas = this.valid
      ? applyHomography(this.H, 0.5, 0.5)
      : { x: (tl.x + tr.x + br.x + bl.x) * 0.25, y: (tl.y + tr.y + br.y + bl.y) * 0.25, valid: true };

    this.vanishingLine = this._computeVanishingLine();
    this._centerHorizonDist = this.vanishingLine.finite
      ? Math.max(1, this.signedDistanceToHorizon(this._centerCanvas.x, this._centerCanvas.y))
      : 400;

    if (this.vanishingLine.finite) {
      const midX = this._centerCanvas.x;
      this.horizonY = Math.abs(this.vanishingLine.ny) > 1e-4
        ? -(this.vanishingLine.nx * midX + this.vanishingLine.d0) / this.vanishingLine.ny
        : Math.min(tl.y, tr.y) - 120;
    } else if (this.depthVanishingPoint.finite) {
      this.horizonY = this.depthVanishingPoint.y;
    } else {
      this.horizonY = Math.min(tl.y, tr.y) - 120;
    }

    this._midRawScale = this.valid
      ? Math.max(0.05, this._rawPixelsPerSquareAtQuadUV(0.5, 0.5) / this.gridSize)
      : 1.0;
    this._midVisualScale = this.valid
      ? Math.max(0.05, this._rawUnitUPixelsAtQuadUV(0.5, 0.5) / (VISUAL_SCALE_REF_SQUARES * this.gridSize))
      : 1.0;

    const nearPt = this.valid ? applyHomography(this.H, 0.5, 1.0) : { x: (bl.x + br.x) * 0.5, y: (bl.y + br.y) * 0.5 };
    this._nearHorizonDist = this.vanishingLine.finite
      ? Math.max(this._centerHorizonDist * 1.15, this.signedDistanceToHorizon(nearPt.x, nearPt.y))
      : 600;
  }

  _computeVanishingLine() {
    const [tl, tr, br, bl] = this.corners;
    const fallbackTx = tr.x - tl.x;
    const fallbackTy = tr.y - tl.y;
    const fallbackLen = Math.max(1e-6, Math.hypot(fallbackTx, fallbackTy));
    const defTx = fallbackTx / fallbackLen;
    const defTy = fallbackTy / fallbackLen;
    let defNx = -defTy;
    let defNy = defTx;
    const farMidX = (tl.x + tr.x) * 0.5;
    const farMidY = (tl.y + tr.y) * 0.5;
    const nearMidX = (bl.x + br.x) * 0.5;
    const nearMidY = (bl.y + br.y) * 0.5;
    if ((nearMidX - farMidX) * defNx + (nearMidY - farMidY) * defNy < 0) {
      defNx = -defNx;
      defNy = -defNy;
    }

    if (!this.HInv) {
      return {
        finite: false,
        nx: defNx,
        ny: defNy,
        d0: -(defNx * farMidX + defNy * farMidY) + 120,
        tx: defTx,
        ty: defTy,
        rollRad: Math.atan2(defTy, defTx),
        rollDeg: (Math.atan2(defTy, defTx) * 180) / Math.PI
      };
    }

    // Vanishing line l_inf = H^-T * [0, 0, 1]^T (row 2 of HInv), oriented positive on the ground side.
    const a = this.HInv[6];
    const b = this.HInv[7];
    const c = this.HInv[8];
    const norm = Math.hypot(a, b);
    if (norm < 1e-10) {
      return {
        finite: false,
        nx: defNx,
        ny: defNy,
        d0: -(defNx * farMidX + defNy * farMidY) + 120,
        tx: defTx,
        ty: defTy,
        rollRad: Math.atan2(defTy, defTx),
        rollDeg: (Math.atan2(defTy, defTx) * 180) / Math.PI
      };
    }

    const rawCenter = a * this._centerCanvas.x + b * this._centerCanvas.y + c;
    const sign = rawCenter >= 0 ? 1 : -1;
    const nx = (a * sign) / norm;
    const ny = (b * sign) / norm;
    const d0 = (c * sign) / norm;

    let tx = ny;
    let ty = -nx;
    if (tx < 0) {
      tx = -tx;
      ty = -ty;
    }
    const rollRad = Math.atan2(ty, tx);
    return {
      finite: true,
      nx,
      ny,
      d0,
      tx,
      ty,
      rollRad,
      rollDeg: (rollRad * 180) / Math.PI
    };
  }

  signedDistanceToHorizon(x, y) {
    const vl = this.vanishingLine;
    return vl.nx * x + vl.ny * y + vl.d0;
  }

  isBelowHorizon(x, y, marginPx = this.horizonMarginPx) {
    if (!this.vanishingLine.finite) return true;
    return this.signedDistanceToHorizon(x, y) >= marginPx;
  }

  clampScreenPointToHorizon(x, y, marginPx = this.horizonMarginPx) {
    if (!this.vanishingLine.finite) return { x, y, clamped: false };
    const dist = this.signedDistanceToHorizon(x, y);
    if (dist >= marginPx) return { x, y, clamped: false };
    const push = marginPx - dist;
    return {
      x: x + this.vanishingLine.nx * push,
      y: y + this.vanishingLine.ny * push,
      clamped: true
    };
  }

  getHorizonDirection() {
    return { tx: this.vanishingLine.tx, ty: this.vanishingLine.ty };
  }

  getProjectiveSortKey(x, y) {
    return this.signedDistanceToHorizon(x, y);
  }

  getHorizonLineSegment(rect, offsetBelowPx = 0) {
    if (!this.vanishingLine.finite) return null;
    const r = rect ?? { x: 0, y: 0, width: 1600, height: 900 };
    const vl = this.vanishingLine;
    const poly = [
      { x: r.x, y: r.y },
      { x: r.x + r.width, y: r.y },
      { x: r.x + r.width, y: r.y + r.height },
      { x: r.x, y: r.y + r.height }
    ];
    const targetD = vl.d0 - offsetBelowPx;
    const px = -vl.nx * targetD;
    const py = -vl.ny * targetD;
    return clipInfiniteLineToConvexPolygon(
      { x: px - vl.tx * 1000, y: py - vl.ty * 1000 },
      { x: px + vl.tx * 1000, y: py + vl.ty * 1000 },
      poly
    );
  }

  getVisibleGroundPolygon(rect, marginPx = this.horizonMarginPx) {
    const r = rect ?? { x: 0, y: 0, width: 1600, height: 900 };
    const box = [
      { x: r.x, y: r.y },
      { x: r.x + r.width, y: r.y },
      { x: r.x + r.width, y: r.y + r.height },
      { x: r.x, y: r.y + r.height }
    ];
    if (!this.vanishingLine.finite) return box;
    return clipPolygonByHalfPlane(box, this.vanishingLine.nx, this.vanishingLine.ny, this.vanishingLine.d0, marginPx);
  }

  uvToCanvas(u, v) {
    if (!this.H) return { x: 0, y: 0, w: 1, valid: false };
    return applyHomography(this.H, u, warpDepthV(v, this.depthCurve));
  }

  canvasToUV(x, y) {
    if (!this.HInv) return { u: 0.5, v: 0.5, vq: 0.5, w: 1, valid: false, inside: false };
    const res = applyHomography(this.HInv, x, y);
    if (!res.valid) return { u: 0.5, v: 0.5, vq: 0.5, w: 0, valid: false, inside: false };
    const u = res.x;
    const vq = res.y;
    const v = unwarpDepthV(vq, this.depthCurve);
    return {
      u,
      v,
      vq,
      w: res.w,
      valid: true,
      inside: u >= -1e-4 && u <= 1 + 1e-4 && v >= -1e-4 && v <= 1 + 1e-4
    };
  }

  _rawUnitUPixelsAtQuadUV(u, vq) {
    if (!this.H) return this.gridSize * VISUAL_SCALE_REF_SQUARES;
    const H = this.H;
    const w = H[6] * u + H[7] * vq + H[8];
    if (w <= 0.05) return this.gridSize * VISUAL_SCALE_REF_SQUARES * (this.data.minScale ?? 0.14);

    const X = H[0] * u + H[1] * vq + H[2];
    const Y = H[3] * u + H[4] * vq + H[5];
    const invW2 = 1 / (w * w);
    return Math.hypot((H[0] * w - H[6] * X) * invW2, (H[3] * w - H[6] * Y) * invW2);
  }

  _rawPixelsPerSquareAtQuadUV(u, vq) {
    return this._rawUnitUPixelsAtQuadUV(u, vq) / Math.max(0.5, Number(this.data.worldWidth) || VISUAL_SCALE_REF_SQUARES);
  }

  getLocalPixelsPerSquare(u, v) {
    if (this.vanishingLine.finite) {
      const pt = this.uvToCanvas(u, v);
      if (pt.valid) {
        const s = Math.max(this.horizonMarginPx * 0.25, this.signedDistanceToHorizon(pt.x, pt.y));
        return this._midRawScale * this.gridSize * (s / this._centerHorizonDist);
      }
    }
    return this._rawPixelsPerSquareAtQuadUV(u, warpDepthV(v, this.depthCurve));
  }

  // True projective scale is proportional to perpendicular distance from the tilted vanishing line l_inf.
  getScaleAtCanvas(x, y) {
    const mid = this._midVisualScale || 1.0;
    let ratio = 1.0;
    if (this.vanishingLine.finite) {
      const s = Math.max(this.horizonMarginPx * 0.25, this.signedDistanceToHorizon(x, y));
      ratio = Math.max(0.04, s / this._centerHorizonDist);
    } else {
      const uv = this.canvasToUV(x, y);
      if (uv.valid) {
        const baseRaw = this._rawUnitUPixelsAtQuadUV(uv.u, uv.vq) / (VISUAL_SCALE_REF_SQUARES * this.gridSize);
        ratio = Math.max(0.04, baseRaw / mid);
      }
    }
    const deformed = mid * Math.pow(ratio, this.perspectiveDeform);
    const scaled = deformed * (Number(this.data.referenceScale) || 1.0);
    return Math.min(Number(this.data.maxScale) || 3.5, Math.max(Number(this.data.minScale) || 0.14, scaled));
  }

  getScaleAtUV(u, v) {
    const pt = this.uvToCanvas(u, v);
    if (pt.valid) return this.getScaleAtCanvas(pt.x, pt.y);
    return Math.max(Number(this.data.minScale) || 0.14, this._midVisualScale * (Number(this.data.referenceScale) || 1.0));
  }

  getFloorElevationAtUV(u, v) {
    const { baseElevation, slopeEndElevation, slopeAxis } = this.data;
    const base = +baseElevation || 0;
    const t = Math.min(1, Math.max(0, slopeAxis === "u" ? u : 1 - v));
    return base + ((slopeEndElevation ?? base) - base) * t;
  }

  getNormalizedDepthAtCanvas(x, y) {
    if (this.vanishingLine.finite) {
      const s = this.signedDistanceToHorizon(x, y);
      const span = Math.max(20, this._nearHorizonDist - this.horizonMarginPx);
      const normNear = (s - this.horizonMarginPx) / span;
      return Math.min(1, Math.max(0, 1 - normNear));
    }
    const uv = this.canvasToUV(x, y);
    return this.getNormalizedDepth(uv.u, uv.v);
  }

  getNormalizedDepth(u, v) {
    if (this.vanishingLine.finite) {
      const pt = this.uvToCanvas(u, v);
      if (pt.valid) return this.getNormalizedDepthAtCanvas(pt.x, pt.y);
    }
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
