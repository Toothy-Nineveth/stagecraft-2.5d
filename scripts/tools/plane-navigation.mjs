import { getSceneRect, isTypingTarget } from "../core/foundry-compat.mjs";
import { closestPointOnPolygon, isPointInPolygon, resolveTokenPlane } from "../math/plane-solver.mjs";

const BOUNDED_MIN_V = 0.02;
const BOUNDED_MAX_V = 0.99;

export function computeDirectionalAnimationSpeed({
  dx = 0,
  dy = 0,
  plane = null,
  moveSpeedX = 1.0,
  moveSpeedY = 1.0,
  baseSpeed = 6
}) {
  const sx = Math.min(2.5, Math.max(0.1, Number(moveSpeedX) || 1.0));
  const sy = Math.min(2.5, Math.max(0.1, Number(moveSpeedY) || 1.0));
  const dist2 = dx * dx + dy * dy;
  if (dist2 < 1e-4) return Math.max(0.4, Math.min(20, Number((baseSpeed * ((sx + sy) * 0.5)).toFixed(2))));

  const dir = plane?.getHorizonDirection?.() ?? { tx: 1, ty: 0 };
  const cH = dx * dir.tx + dy * dir.ty;
  const cV = dx * -dir.ty + dy * dir.tx;
  const wH = (cH * cH) / dist2;
  const wV = (cV * cV) / dist2;
  const mult = wH * sx + wV * sy;
  return Math.max(0.4, Math.min(20, Number((baseSpeed * mult).toFixed(2))));
}

export function clampCanvasPointToPlayable({ x, y, plane, sceneRect = null }) {
  if (!plane?.valid) return { x, y, clamped: false };
  const margin = plane.horizonMarginPx;
  let cx = x;
  let cy = y;
  let clamped = false;

  const hClamped = plane.clampScreenPointToHorizon(cx, cy, margin);
  if (hClamped.clamped) {
    cx = hClamped.x;
    cy = hClamped.y;
    clamped = true;
  }

  const walkPoly = plane.data.walkablePolygon;
  if (Array.isArray(walkPoly) && walkPoly.length >= 3) {
    if (!isPointInPolygon(cx, cy, walkPoly)) {
      const snapped = closestPointOnPolygon(cx, cy, walkPoly);
      cx = snapped.x;
      cy = snapped.y;
      clamped = true;
      const reHorizon = plane.clampScreenPointToHorizon(cx, cy, margin);
      if (reHorizon.clamped) {
        cx = reHorizon.x;
        cy = reHorizon.y;
      }
    }
    return { x: cx, y: cy, clamped };
  }

  if (!plane.unbounded) {
    const uv = plane.canvasToUV(cx, cy);
    if (uv.valid) {
      const nu = Math.min(0.99, Math.max(0.01, uv.u));
      const nv = Math.min(BOUNDED_MAX_V, Math.max(BOUNDED_MIN_V, uv.v));
      if (Math.abs(nu - uv.u) > 1e-4 || Math.abs(nv - uv.v) > 1e-4) {
        const pt = plane.uvToCanvas(nu, nv);
        if (pt.valid) {
          cx = pt.x;
          cy = pt.y;
          clamped = true;
        }
      }
    }
    return { x: cx, y: cy, clamped };
  }

  const r = sceneRect ?? getSceneRect();
  if (r) {
    const pad = 10;
    const minX = r.x + pad;
    const maxX = r.x + r.width - pad;
    const minY = r.y + pad;
    const maxY = r.y + r.height - pad;
    const nx = Math.min(maxX, Math.max(minX, cx));
    const ny = Math.min(maxY, Math.max(minY, cy));
    if (Math.abs(nx - cx) > 0.5 || Math.abs(ny - cy) > 0.5) {
      cx = nx;
      cy = ny;
      clamped = true;
      const reH = plane.clampScreenPointToHorizon(cx, cy, margin);
      if (reH.clamped) {
        cx = reH.x;
        cy = reH.y;
      }
    }
  }

  return { x: cx, y: cy, clamped };
}

export function computePerspectiveStep({
  canvasX,
  canvasY,
  elevation = 0,
  duSquares = 0,
  dvSquares = 0,
  compiledPlanes,
  preferredPlaneId = null,
  clampToPlane = true,
  sceneRect = null
}) {
  const match = resolveTokenPlane(canvasX, canvasY, elevation, compiledPlanes, preferredPlaneId);
  if (!match?.plane?.valid) return null;

  const plane = match.plane;
  const worldW = Math.max(1, Number(plane.data.worldWidth) || 8);
  const worldH = Math.max(1, Number(plane.data.worldHeight) || 8);

  const nextU = match.u + duSquares / worldW;
  const nextV = match.v + dvSquares / worldH;

  let rawPt = plane.uvToCanvas(nextU, nextV);
  const crossedHorizon = !rawPt.valid || (plane.vanishingLine.finite && !plane.isBelowHorizon(rawPt.x, rawPt.y, plane.horizonMarginPx));

  // Intersect the perspective movement ray directly with the tilted far-clip line to prevent horizon blowup.
  if (crossedHorizon) {
    const s0 = plane.signedDistanceToHorizon(canvasX, canvasY);
    const probe = plane.uvToCanvas(match.u + (nextU - match.u) * 0.01, match.v + (nextV - match.v) * 0.01);
    const s1 = probe.valid ? plane.signedDistanceToHorizon(probe.x, probe.y) : s0;
    const ds = s1 - s0;
    if (probe.valid && ds < -1e-6) {
      const t = (plane.horizonMarginPx - s0) / ds;
      rawPt = {
        x: canvasX + (probe.x - canvasX) * t,
        y: canvasY + (probe.y - canvasY) * t,
        valid: true
      };
    } else {
      const h = plane.clampScreenPointToHorizon(canvasX, canvasY, plane.horizonMarginPx);
      rawPt = { x: h.x, y: h.y, valid: true };
    }
  }

  const linkedIds = new Set((plane.data.links ?? []).map((l) => (typeof l === "string" ? l : l?.targetPlaneId)));
  if (linkedIds.size > 0 && rawPt.valid) {
    for (const other of compiledPlanes) {
      if (other.id === plane.id || !linkedIds.has(other.id)) continue;
      const otherWalk = other.data.walkablePolygon;
      const otherUV = other.canvasToUV(rawPt.x, rawPt.y);
      const inOther = Array.isArray(otherWalk) && otherWalk.length >= 3
        ? isPointInPolygon(rawPt.x, rawPt.y, otherWalk)
        : (otherUV.valid && otherUV.inside);
      if (inOther && other.isBelowHorizon(rawPt.x, rawPt.y, other.horizonMarginPx)) {
        const clampedOther = clampToPlane
          ? clampCanvasPointToPlayable({ x: rawPt.x, y: rawPt.y, plane: other, sceneRect })
          : rawPt;
        const fUV = other.canvasToUV(clampedOther.x, clampedOther.y);
        return {
          x: clampedOther.x,
          y: clampedOther.y,
          planeId: other.id,
          u: fUV.u,
          v: fUV.v,
          depth: other.getNormalizedDepthAtCanvas(clampedOther.x, clampedOther.y),
          floorElevation: other.getFloorElevationAtUV(fUV.u, fUV.v),
          autoSnapElevation: Boolean(other.data.autoSnapElevation)
        };
      }
    }
  }

  const finalPt = clampToPlane
    ? clampCanvasPointToPlayable({ x: rawPt.x, y: rawPt.y, plane, sceneRect })
    : plane.clampScreenPointToHorizon(rawPt.x, rawPt.y, plane.horizonMarginPx);

  const finalUV = plane.canvasToUV(finalPt.x, finalPt.y);
  if (!finalUV.valid) return null;

  return {
    x: finalPt.x,
    y: finalPt.y,
    planeId: plane.id,
    u: finalUV.u,
    v: finalUV.v,
    depth: plane.getNormalizedDepthAtCanvas(finalPt.x, finalPt.y),
    floorElevation: plane.getFloorElevationAtUV(finalUV.u, finalUV.v),
    autoSnapElevation: Boolean(plane.data.autoSnapElevation)
  };
}

export function snapCanvasPointToPlane({
  canvasX,
  canvasY,
  elevation = 0,
  compiledPlanes,
  preferredPlaneId = null,
  snapGrid = false,
  clampHorizon = true,
  sceneRect = null
}) {
  if (!compiledPlanes?.length) return null;
  const prefPlane = preferredPlaneId ? compiledPlanes.find((p) => p.id === preferredPlaneId) : null;
  const skyOnPreferred = prefPlane?.valid && clampHorizon && !prefPlane.isBelowHorizon(canvasX, canvasY, prefPlane.horizonMarginPx);
  const match = skyOnPreferred ? null : resolveTokenPlane(canvasX, canvasY, elevation, compiledPlanes, preferredPlaneId);
  const plane = match?.plane ?? prefPlane ?? compiledPlanes[0];
  if (!plane?.valid) return null;

  let cx = canvasX;
  let cy = canvasY;
  let changed = false;

  if (clampHorizon) {
    const h = plane.clampScreenPointToHorizon(cx, cy, plane.horizonMarginPx);
    if (h.clamped) {
      cx = h.x;
      cy = h.y;
      changed = true;
    }
  }

  if (Array.isArray(plane.data.walkablePolygon) && plane.data.walkablePolygon.length >= 3 && clampHorizon) {
    if (!isPointInPolygon(cx, cy, plane.data.walkablePolygon)) {
      const snapped = closestPointOnPolygon(cx, cy, plane.data.walkablePolygon);
      cx = snapped.x;
      cy = snapped.y;
      const reH = plane.clampScreenPointToHorizon(cx, cy, plane.horizonMarginPx);
      cx = reH.x;
      cy = reH.y;
      changed = true;
    }
  } else if (!plane.unbounded && clampHorizon) {
    const uvCheck = plane.canvasToUV(cx, cy);
    if (uvCheck.valid && !uvCheck.inside) {
      const clampedPt = clampCanvasPointToPlayable({ x: cx, y: cy, plane, sceneRect });
      if (clampedPt.clamped) {
        cx = clampedPt.x;
        cy = clampedPt.y;
        changed = true;
      }
    }
  }

  const uv = plane.canvasToUV(cx, cy);
  if (!uv.valid) return null;
  let u = uv.u;
  let v = uv.v;

  if (snapGrid) {
    const worldW = Math.max(1, Number(plane.data.worldWidth) || 8);
    const worldH = Math.max(1, Number(plane.data.worldHeight) || 8);
    const su = (Math.floor(u * worldW) + 0.5) / worldW;
    const sv = (Math.floor(v * worldH) + 0.5) / worldH;
    const sPt = plane.uvToCanvas(su, sv);
    if (sPt.valid && (!clampHorizon || plane.isBelowHorizon(sPt.x, sPt.y, plane.horizonMarginPx))) {
      cx = sPt.x;
      cy = sPt.y;
      u = su;
      v = sv;
      changed = true;
    }
  }

  if (!changed) return null;
  return { x: cx, y: cy, u, v, planeId: plane.id };
}

export class PlaneNavigationController {
  constructor(controller) {
    this.controller = controller;
    this._onKeyDown = this._handleKeyDown.bind(this);
    this._attached = false;
    this._moving = false;
  }

  attach() {
    if (this._attached || typeof window === "undefined") return;
    window.addEventListener("keydown", this._onKeyDown, { capture: true });
    this._attached = true;
  }

  detach() {
    if (!this._attached || typeof window === "undefined") return;
    window.removeEventListener("keydown", this._onKeyDown, { capture: true });
    this._attached = false;
  }

  async _handleKeyDown(event) {
    const stage = this.controller.stageRenderer;
    if (!stage?._stageActive || !stage.config?.enabled) return;
    if (stage.config.navigation?.perspectiveKeys === false) return;
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (isTypingTarget(event.target) || isTypingTarget(document.activeElement)) return;
    if (this.controller.canvasEditor?.mode && this.controller.canvasEditor.mode !== "none") return;

    const controlled = canvas?.tokens?.controlled ?? [];
    if (!controlled.length) return;

    const key = event.key.toLowerCase();
    const code = event.code || "";
    let du = 0, dv = 0, dElev = 0;
    const step = event.shiftKey ? 0.5 : 1.0;

    if (key === "w" || key === "arrowup" || code === "Numpad8") dv = -step;
    else if (key === "s" || key === "arrowdown" || code === "Numpad2") dv = step;
    else if (key === "a" || key === "arrowleft" || code === "Numpad4") du = -step;
    else if (key === "d" || key === "arrowright" || code === "Numpad6") du = step;
    else if (code === "Numpad7") { du = -step; dv = -step; }
    else if (code === "Numpad9") { du = step; dv = -step; }
    else if (code === "Numpad1") { du = -step; dv = step; }
    else if (code === "Numpad3") { du = step; dv = step; }
    else if (key === "pageup" || key === "e") dElev = Number(canvas?.scene?.grid?.distance) || 5;
    else if (key === "pagedown" || key === "q") dElev = -(Number(canvas?.scene?.grid?.distance) || 5);
    else return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    if (this._moving) return;
    this._moving = true;

    try {
      const sceneRect = getSceneRect();
      const nav = stage.config.navigation ?? {};
      const speedX = Math.min(2.5, Math.max(0.1, Number(nav.moveSpeedX) || 1.0));
      const speedY = Math.min(2.5, Math.max(0.1, Number(nav.moveSpeedY) || 1.0));
      const scaledDu = du * speedX;
      const scaledDv = dv * speedY;
      const updates = [];
      let totalDx = 0;
      let totalDy = 0;
      let moveCount = 0;
      let refPlane = stage.planes[0] ?? null;

      for (const token of controlled) {
        if (!token.isOwner) continue;
        if (dElev !== 0) {
          const nextElev = Math.round(((Number(token.document.elevation) || 0) + dElev) * 10) / 10;
          updates.push({ _id: token.id, elevation: nextElev });
          continue;
        }

        const cutout = stage.getCutout(token.id);
        const cx = token.x + (token.w || 100) * 0.5;
        const cy = token.y + (token.h || 100) * 0.5;
        const res = computePerspectiveStep({
          canvasX: cx,
          canvasY: cy,
          elevation: Number(token.document.elevation) || 0,
          duSquares: scaledDu,
          dvSquares: scaledDv,
          compiledPlanes: stage.planes,
          preferredPlaneId: cutout?.lastPlaneId,
          clampToPlane: nav.clampToPlane !== false,
          sceneRect
        });
        if (!res) continue;

        const targetX = Math.round(res.x - (token.w || 100) * 0.5);
        const targetY = Math.round(res.y - (token.h || 100) * 0.5);
        totalDx += Math.abs(targetX - token.x);
        totalDy += Math.abs(targetY - token.y);
        moveCount++;
        refPlane = stage.planesById.get(res.planeId) ?? refPlane;

        const patch = { _id: token.id, x: targetX, y: targetY };
        if (res.autoSnapElevation && Math.abs(res.floorElevation - (Number(token.document.elevation) || 0)) >= 0.2) {
          patch.elevation = Math.round(res.floorElevation * 10) / 10;
        }
        updates.push(patch);
      }

      if (updates.length > 0 && canvas?.scene) {
        const baseSpeed = Number(globalThis.CONFIG?.Token?.movement?.defaultSpeed) || 6;
        const movementSpeed = moveCount > 0
          ? computeDirectionalAnimationSpeed({
              dx: scaledDu !== 0 ? (totalDx || 1) : 0,
              dy: scaledDv !== 0 ? (totalDy || 1) : 0,
              plane: refPlane,
              moveSpeedX: speedX,
              moveSpeedY: speedY,
              baseSpeed
            })
          : baseSpeed;
        await canvas.scene.updateEmbeddedDocuments("Token", updates, {
          stagecraftNav: true,
          animate: true,
          animation: { movementSpeed }
        });
      }
    } finally {
      this._moving = false;
    }
  }

  async setTokenDepth(token, { depth = null, u = null, elevation = null, planeId = null } = {}) {
    const stage = this.controller.stageRenderer;
    if (!token?.isOwner || !stage?.planes?.length) return false;

    const cutout = stage.getCutout(token.id);
    const cx = token.x + (token.w || 100) * 0.5;
    const cy = token.y + (token.h || 100) * 0.5;
    const currElev = Number(token.document.elevation) || 0;
    const match = resolveTokenPlane(cx, cy, currElev, stage.planes, planeId ?? cutout?.lastPlaneId);
    const plane = (planeId ? stage.planesById.get(planeId) : null) ?? match?.plane ?? stage.planes[0];
    if (!plane?.valid) return false;

    let dest = { x: cx, y: cy };
    const sceneRect = getSceneRect();

    if (depth !== null && plane.vanishingLine.finite) {
      const clampedDepth = Math.min(0.99, Math.max(0, Number(depth)));
      const targetS = plane.horizonMarginPx + (1 - clampedDepth) * Math.max(20, plane._nearHorizonDist - plane.horizonMarginPx);
      const curS = Math.max(plane.horizonMarginPx * 0.25, plane.signedDistanceToHorizon(cx, cy));
      const vl = plane.vanishingLine;
      if (plane.depthVanishingPoint?.finite) {
        const vp = plane.depthVanishingPoint;
        const scaleRay = targetS / curS;
        dest = {
          x: vp.x + (cx - vp.x) * scaleRay,
          y: vp.y + (cy - vp.y) * scaleRay
        };
      } else {
        const delta = targetS - curS;
        dest = { x: cx + vl.nx * delta, y: cy + vl.ny * delta };
      }
    } else {
      const targetU = u !== null ? Number(u) : (match?.u ?? 0.5);
      const targetV = depth !== null ? Math.min(BOUNDED_MAX_V, Math.max(BOUNDED_MIN_V, 1 - Number(depth))) : (match?.v ?? 0.5);
      const pt = plane.uvToCanvas(targetU, targetV);
      if (!pt.valid) return false;
      dest = pt;
    }

    const clamped = clampCanvasPointToPlayable({ x: dest.x, y: dest.y, plane, sceneRect });
    const uv = plane.canvasToUV(clamped.x, clamped.y);
    const patch = {
      x: Math.round(clamped.x - (token.w || 100) * 0.5),
      y: Math.round(clamped.y - (token.h || 100) * 0.5)
    };
    if (elevation !== null) {
      patch.elevation = Number(elevation);
    } else if (uv.valid && plane.data.autoSnapElevation && Math.abs((plane.data.slopeEndElevation ?? 0) - (plane.data.baseElevation ?? 0)) > 0.01) {
      patch.elevation = Math.round(plane.getFloorElevationAtUV(uv.u, uv.v) * 10) / 10;
    }

    await token.document.update(patch, { stagecraftNav: true });
    return true;
  }
}
