import { ProjectivePlane } from "./homography.mjs";

export function isPointInPolygon(x, y, poly) {
  if (!Array.isArray(poly) || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = ((yi > y) !== (yj > y))
      && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-9) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

export function closestPointOnPolygon(x, y, poly) {
  if (!Array.isArray(poly) || poly.length < 3) return { x, y };
  if (isPointInPolygon(x, y, poly)) return { x, y };
  let bestX = poly[0].x;
  let bestY = poly[0].y;
  let bestDist2 = Infinity;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-8 ? Math.min(1, Math.max(0, ((x - a.x) * dx + (y - a.y) * dy) / len2)) : 0;
    const px = a.x + dx * t;
    const py = a.y + dy * t;
    const d2 = (x - px) * (x - px) + (y - py) * (y - py);
    if (d2 < bestDist2) {
      bestDist2 = d2;
      bestX = px;
      bestY = py;
    }
  }
  return { x: bestX, y: bestY };
}

export function compilePlanes(sceneConfig, gridSize = 100) {
  const planes = [];
  for (const p of sceneConfig?.planes ?? []) {
    if (p.enabled === false) continue;
    const compiled = new ProjectivePlane(p, gridSize);
    if (compiled.valid) planes.push(compiled);
  }
  return planes;
}

export function resolveTokenPlane(x, y, tokenElevation, compiledPlanes, preferredPlaneId = null) {
  if (!compiledPlanes?.length) return null;

  const elev = Number(tokenElevation) || 0;

  // Fast path for single-plane scenes avoids allocating candidate arrays every tick.
  if (compiledPlanes.length === 1) {
    const plane = compiledPlanes[0];
    if (plane.vanishingLine.finite && plane.signedDistanceToHorizon(x, y) < 2) return null;
    const uv = plane.canvasToUV(x, y);
    if (!uv.valid) return null;
    if (plane.H[6] * uv.u + plane.H[7] * (uv.vq ?? uv.v) + plane.H[8] <= 0.02) return null;
    const hasWalkPoly = Array.isArray(plane.data.walkablePolygon) && plane.data.walkablePolygon.length >= 3;
    const inside = hasWalkPoly
      ? isPointInPolygon(x, y, plane.data.walkablePolygon)
      : (plane.unbounded ? true : uv.inside);
    return finalizePlaneResult({
      plane,
      x,
      y,
      u: uv.u,
      v: uv.v,
      inside,
      floorElev: plane.getFloorElevationAtUV(uv.u, uv.v)
    }, elev);
  }

  const candidates = [];
  let linkedFromPrev = null;
  if (preferredPlaneId) {
    const prev = compiledPlanes.find((p) => p.id === preferredPlaneId);
    const links = prev?.data?.links;
    if (links?.length) {
      linkedFromPrev = new Set();
      for (const link of links) {
        const id = typeof link === "string" ? link : link?.targetPlaneId;
        if (id) linkedFromPrev.add(id);
      }
    }
  }

  for (const plane of compiledPlanes) {
    if (plane.vanishingLine.finite && plane.signedDistanceToHorizon(x, y) < 2) continue;
    const uv = plane.canvasToUV(x, y);
    if (!uv.valid) continue;
    if (plane.H[6] * uv.u + plane.H[7] * (uv.vq ?? uv.v) + plane.H[8] <= 0.02) continue;

    const hasWalkPoly = Array.isArray(plane.data.walkablePolygon) && plane.data.walkablePolygon.length >= 3;
    const inPlayable = hasWalkPoly
      ? isPointInPolygon(x, y, plane.data.walkablePolygon)
      : (plane.unbounded ? true : uv.inside);

    const floorElev = plane.getFloorElevationAtUV(uv.u, uv.v);
    candidates.push({
      plane,
      x,
      y,
      u: uv.u,
      v: uv.v,
      inside: inPlayable,
      isSpecific: hasWalkPoly || !plane.unbounded,
      outDist: hasWalkPoly ? (inPlayable ? 0 : 1) : (plane.unbounded ? 0 : plane.distanceOutsideUV(uv.u, uv.v)),
      floorElev,
      elevDiff: elev - floorElev,
      absElevDiff: Math.abs(elev - floorElev),
      isPreferred: plane.id === preferredPlaneId,
      isLinked: linkedFromPrev ? linkedFromPrev.has(plane.id) : false
    });
  }

  if (!candidates.length) return null;

  const inside = candidates.filter((c) => c.inside);
  if (inside.length > 0) {
    inside.sort((a, b) => {
      const aBelow = a.elevDiff >= -0.5 ? 0 : 1;
      const bBelow = b.elevDiff >= -0.5 ? 0 : 1;
      if (aBelow !== bBelow) return aBelow - bBelow;
      if (Math.abs(a.absElevDiff - b.absElevDiff) > 0.5) return a.absElevDiff - b.absElevDiff;
      if (a.isSpecific !== b.isSpecific) return a.isSpecific ? -1 : 1;
      if (a.isPreferred !== b.isPreferred) return a.isPreferred ? -1 : 1;
      if (a.isLinked !== b.isLinked) return a.isLinked ? -1 : 1;
      return b.floorElev - a.floorElev;
    });
    return finalizePlaneResult(inside[0], elev);
  }

  const extrap = candidates.filter((c) => c.plane.data.extrapolateOutside !== false);
  const pool = extrap.length > 0 ? extrap : candidates;
  pool.sort((a, b) => (Math.abs(a.outDist - b.outDist) > 0.04 ? a.outDist - b.outDist : a.absElevDiff - b.absElevDiff));
  return finalizePlaneResult(pool[0], elev);
}

function finalizePlaneResult(match, tokenElevation) {
  const { plane, x, y, u, v, inside, floorElev } = match;
  const scale = plane.getScaleAtCanvas(x, y);
  const elevationAboveFloor = Math.max(0, tokenElevation - floorElev);
  return {
    plane,
    planeId: plane.id,
    u,
    v,
    inside,
    scale,
    depth: plane.getNormalizedDepthAtCanvas(x, y),
    sortDepth: plane.getProjectiveSortKey(x, y),
    floorElevation: floorElev,
    tokenElevation,
    elevationAboveFloor,
    liftPixels: plane.elevationToLiftPixels(elevationAboveFloor, scale)
  };
}

export function computeDepthSortKey({
  canvasY,
  elevationAboveFloor = 0,
  isMask = false,
  maskElevationTop = 12
}) {
  const base = Math.round(canvasY * 10);
  if (isMask) return base + 2;
  return elevationAboveFloor > maskElevationTop
    ? base + Math.round((elevationAboveFloor - maskElevationTop) * 500)
    : base;
}

// Topological depth sort (Kahn) resolves tokens flying over short foreground masks while staying behind tall ones.
export function assignExactDepthOrder(items) {
  const n = items.length;
  const zMap = new Map();
  if (n === 0) return zMap;
  if (n === 1) {
    zMap.set(items[0].id, 10);
    return zMap;
  }

  const adj = Array.from({ length: n }, () => []);
  const indeg = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const rel = compareDepthPair(items[i], items[j]);
      if (rel < 0) { adj[i].push(j); indeg[j]++; }
      else if (rel > 0) { adj[j].push(i); indeg[i]++; }
    }
  }

  const ready = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);

  const order = [];
  const visited = new Uint8Array(n);

  while (ready.length > 0) {
    ready.sort((ia, ib) => {
      const diff = items[ia].groundY - items[ib].groundY;
      if (Math.abs(diff) > 0.01) return diff;
      if (items[ia].kind !== items[ib].kind) return items[ia].kind === "token" ? -1 : 1;
      return ia - ib;
    });
    const cur = ready.shift();
    visited[cur] = 1;
    order.push(cur);

    for (const next of adj[cur]) {
      if (--indeg[next] === 0) ready.push(next);
    }
  }

  if (order.length < n) {
    const rest = [];
    for (let i = 0; i < n; i++) if (!visited[i]) rest.push(i);
    rest.sort((ia, ib) => items[ia].groundY - items[ib].groundY);
    order.push(...rest);
  }

  for (let rank = 0; rank < order.length; rank++) {
    zMap.set(items[order[rank]].id, (rank + 1) * 10);
  }
  return zMap;
}

function compareDepthPair(a, b) {
  if (a.kind === "mask" && b.kind === "mask") {
    return Math.abs(a.groundY - b.groundY) > 0.01 ? (a.groundY < b.groundY ? -1 : 1) : 0;
  }

  if (a.kind === "token" && b.kind === "token") {
    if (Math.abs(a.groundY - b.groundY) > 0.5) return a.groundY < b.groundY ? -1 : 1;
    const ea = (a.floorElevation || 0) + (a.elevationAboveFloor || 0);
    const eb = (b.floorElevation || 0) + (b.elevationAboveFloor || 0);
    return Math.abs(ea - eb) > 0.1 ? (ea < eb ? -1 : 1) : 0;
  }

  const token = a.kind === "token" ? a : b;
  const mask = a.kind === "mask" ? a : b;
  const tokenIsA = a.kind === "token";

  if (token.groundY > mask.groundY) return tokenIsA ? 1 : -1;
  if ((token.elevationAboveFloor || 0) > Number(mask.elevationTop ?? 12)) return tokenIsA ? 1 : -1;
  return tokenIsA ? -1 : 1;
}

export function computeDepthEffects(depth, atmosphereConfig) {
  if (!atmosphereConfig?.enabled) return { hazeAmount: 0, blurRadius: 0 };

  const d = Math.min(1, Math.max(0, depth));

  let hazeAmount = 0;
  const hazeStart = Math.min(0.95, Math.max(0, Number(atmosphereConfig.hazeStartDepth) || 0.22));
  const hazeMax = Math.min(0.9, Math.max(0, Number(atmosphereConfig.hazeStrength) || 0));
  if (d > hazeStart && hazeMax > 0) {
    hazeAmount = Math.pow((d - hazeStart) / Math.max(0.01, 1 - hazeStart), 1.35) * hazeMax;
  }

  let blurRadius = 0;
  if (atmosphereConfig.dofEnabled) {
    const focal = Math.min(0.95, Math.max(0.05, 1 - (Number(atmosphereConfig.focalDepth) ?? 0.62)));
    const farMax = Math.max(0, Number(atmosphereConfig.farBlurMax) || 0);
    const nearMax = Math.max(0, Number(atmosphereConfig.nearBlurMax) || 0);

    if (d > focal) {
      blurRadius = Math.pow((d - focal) / Math.max(0.01, 1 - focal), 1.45) * farMax;
    } else if (d < focal) {
      blurRadius = Math.pow((focal - d) / Math.max(0.01, focal), 1.9) * nearMax;
    }
  }

  return { hazeAmount, blurRadius };
}

export function computeDirectionalShadow({
  plane,
  u,
  v,
  elevationAboveFloor = 0,
  cutoutWidthPx = 100,
  cutoutHeightPx = 140,
  sunConfig
}) {
  if (!plane?.valid || !sunConfig?.enabled) return null;

  const azRad = ((Number(sunConfig.azimuth) || 135) * Math.PI) / 180;
  const altRad = (Math.min(84, Math.max(10, Number(sunConfig.altitude) || 42)) * Math.PI) / 180;
  const cotAlt = 1 / Math.tan(altRad);

  const worldW = Math.max(0.5, Number(plane.data.worldWidth) || 10);
  const worldH = Math.max(0.5, Number(plane.data.worldHeight) || 12);
  const pxPerSq = Math.max(4, plane.getLocalPixelsPerSquare(u, v));

  const widthSq = Math.max(0.25, (cutoutWidthPx / pxPerSq) * 0.72);
  const heightSq = Math.max(0.4, (cutoutHeightPx / pxPerSq) * 0.92);

  const elevSq = Math.max(0, elevationAboveFloor) / 5;
  const shrink = 1 / (1 + elevSq * 0.16);
  const alpha = (Number(sunConfig.opacity) ?? 0.5) / (1 + elevSq * 0.22);
  const blur = (Number(sunConfig.softness) ?? 2.8) + elevSq * 2.2;

  const dirX = Math.cos(azRad);
  const dirY = Math.sin(azRad);
  const baseU = u + (dirX * elevSq * cotAlt * 0.65) / worldW;
  const baseV = v + (dirY * elevSq * cotAlt * 0.65) / worldH;

  const lenSq = Math.min(4.5, heightSq * cotAlt * 0.78 * shrink);
  const tipU = baseU + (dirX * lenSq) / worldW;
  const tipV = baseV + (dirY * lenSq) / worldH;

  const perpX = -dirY, perpY = dirX;
  const hwBaseU = (perpX * widthSq * 0.45 * shrink) / worldW;
  const hwBaseV = (perpY * widthSq * 0.45 * shrink) / worldH;
  const hwTipU = hwBaseU * 1.15;
  const hwTipV = hwBaseV * 1.15;

  const pTL = plane.uvToCanvas(tipU - hwTipU, tipV - hwTipV);
  const pTR = plane.uvToCanvas(tipU + hwTipU, tipV + hwTipV);
  const pBR = plane.uvToCanvas(baseU + hwBaseU, baseV + hwBaseV);
  const pBL = plane.uvToCanvas(baseU - hwBaseU, baseV - hwBaseV);
  if (!pTL.valid || !pTR.valid || !pBR.valid || !pBL.valid) return null;

  return {
    corners: [pTL, pTR, pBR, pBL],
    center: plane.uvToCanvas(baseU, baseV),
    alpha: Math.max(0.05, Math.min(0.95, alpha)),
    blur: Math.min(18, blur),
    shrink
  };
}

export function generateTacticalShapeUVs(marker, plane) {
  const worldW = Math.max(0.5, Number(plane.data.worldWidth) || 10);
  const worldH = Math.max(0.5, Number(plane.data.worldHeight) || 12);
  const cx = Number(marker.u) ?? 0.5;
  const cy = Number(marker.v) ?? 0.5;
  const rSq = Math.max(0.25, Number(marker.radiusSquares) || 2);
  const angleRad = ((Number(marker.angleDeg) || 0) * Math.PI) / 180;
  const pts = [];

  if (marker.shape === "circle") {
    for (let i = 0; i < 36; i++) {
      const a = (i / 36) * Math.PI * 2;
      pts.push({ u: cx + (Math.cos(a) * rSq) / worldW, v: cy + (Math.sin(a) * rSq) / worldH });
    }
    return pts;
  }

  if (marker.shape === "cone") {
    const halfCone = (((Number(marker.coneAngleDeg) || 53.13) * Math.PI) / 180) * 0.5;
    pts.push({ u: cx, v: cy });
    for (let i = 0; i <= 20; i++) {
      const a = angleRad - halfCone + (i / 20) * (halfCone * 2);
      pts.push({ u: cx + (Math.cos(a) * rSq) / worldW, v: cy + (Math.sin(a) * rSq) / worldH });
    }
    return pts;
  }

  if (marker.shape === "ray") {
    const hw = Math.max(0.2, Number(marker.widthSquares) || 1) * 0.5;
    const dx = Math.cos(angleRad), dy = Math.sin(angleRad);
    const px = -dy, py = dx;
    return subdivideSquarePoly([
      { x: px * hw, y: py * hw },
      { x: dx * rSq + px * hw, y: dy * rSq + py * hw },
      { x: dx * rSq - px * hw, y: dy * rSq - py * hw },
      { x: -px * hw, y: -py * hw }
    ], cx, cy, worldW, worldH, 4);
  }

  const half = rSq * 0.5;
  const cos = Math.cos(angleRad), sin = Math.sin(angleRad);
  const raw = [
    { x: -half, y: -half },
    { x: half, y: -half },
    { x: half, y: half },
    { x: -half, y: half }
  ].map((p) => ({ x: p.x * cos - p.y * sin, y: p.x * sin + p.y * cos }));
  return subdivideSquarePoly(raw, cx, cy, worldW, worldH, 4);
}

function subdivideSquarePoly(sqPoints, cx, cy, worldW, worldH, subs = 4) {
  const out = [];
  const n = sqPoints.length;
  for (let i = 0; i < n; i++) {
    const a = sqPoints[i], b = sqPoints[(i + 1) % n];
    for (let s = 0; s < subs; s++) {
      const t = s / subs;
      out.push({
        u: cx + (a.x + (b.x - a.x) * t) / worldW,
        v: cy + (a.y + (b.y - a.y) * t) / worldH
      });
    }
  }
  return out;
}
