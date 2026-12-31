// perspective WASD/arrows + horizon clamping + perspective grid snap so tokens actually walk to the horizon rahhhh

import { resolveTokenPlane } from "../math/plane-solver.mjs";

const HORIZON_MIN_V = 0.02;
const CAMERA_MAX_V = 0.99;

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el.isContentEditable);
}

// step (du, dv) in perspective squares; dv < 0 walks to horizon, dv > 0 walks to camera
export function computePerspectiveStep({
  canvasX,
  canvasY,
  elevation = 0,
  duSquares = 0,
  dvSquares = 0,
  compiledPlanes,
  preferredPlaneId = null,
  clampToPlane = true
}) {
  const match = resolveTokenPlane(canvasX, canvasY, elevation, compiledPlanes, preferredPlaneId);
  if (!match?.plane?.valid) return null;

  const plane = match.plane;
  const worldW = Math.max(1, Number(plane.data.worldWidth) || 10);
  const worldH = Math.max(1, Number(plane.data.worldHeight) || 12);

  let nextU = match.u + duSquares / worldW;
  let nextV = match.v + dvSquares / worldH;

  // check if stepping crosses into a linked sub-plane before clamping
  if (nextU < 0 || nextU > 1 || nextV < HORIZON_MIN_V || nextV > CAMERA_MAX_V) {
    const rawPt = plane.uvToCanvas(nextU, nextV);
    if (rawPt.valid) {
      const linkedIds = new Set((plane.data.links ?? []).map((l) => (typeof l === "string" ? l : l?.targetPlaneId)));
      for (const other of compiledPlanes) {
        if (other.id === plane.id || !linkedIds.has(other.id)) continue;
        const otherUV = other.canvasToUV(rawPt.x, rawPt.y);
        if (otherUV.valid && otherUV.inside) {
          const outPt = other.uvToCanvas(
            Math.min(0.99, Math.max(0.01, otherUV.u)),
            Math.min(CAMERA_MAX_V, Math.max(HORIZON_MIN_V, otherUV.v))
          );
          if (outPt.valid) {
            return {
              x: outPt.x,
              y: outPt.y,
              planeId: other.id,
              u: otherUV.u,
              v: otherUV.v,
              depth: other.getNormalizedDepth(otherUV.u, otherUV.v),
              floorElevation: other.getFloorElevationAtUV(otherUV.u, otherUV.v),
              autoSnapElevation: Boolean(other.data.autoSnapElevation)
            };
          }
        }
      }
    }
  }

  if (clampToPlane) {
    nextU = Math.min(0.99, Math.max(0.01, nextU));
    nextV = Math.min(CAMERA_MAX_V, Math.max(HORIZON_MIN_V, nextV));
  } else {
    // still never cross horizon singularity or scale explodes
    nextV = Math.max(HORIZON_MIN_V, nextV);
  }

  const dest = plane.uvToCanvas(nextU, nextV);
  if (!dest.valid) return null;

  return {
    x: dest.x,
    y: dest.y,
    planeId: plane.id,
    u: nextU,
    v: nextV,
    depth: plane.getNormalizedDepth(nextU, nextV),
    floorElevation: plane.getFloorElevationAtUV(nextU, nextV),
    autoSnapElevation: Boolean(plane.data.autoSnapElevation)
  };
}

// clamp sky drops onto the far horizon edge & optionally snap to perspective squares
export function snapCanvasPointToPlane({
  canvasX,
  canvasY,
  elevation = 0,
  compiledPlanes,
  preferredPlaneId = null,
  snapGrid = false,
  clampHorizon = true
}) {
  if (!compiledPlanes?.length) return null;
  const match = resolveTokenPlane(canvasX, canvasY, elevation, compiledPlanes, preferredPlaneId);

  // null match = user dragged past the vanishing line into the sky lmao -> pin onto far horizon edge
  if (!match?.plane?.valid) {
    if (!clampHorizon) return null;
    const plane = (preferredPlaneId ? compiledPlanes.find((p) => p.id === preferredPlaneId) : null) ?? compiledPlanes[0];
    if (!plane?.valid) return null;
    const [tl, tr] = plane.corners;
    const ex = tr.x - tl.x;
    const ey = tr.y - tl.y;
    const len2 = Math.max(1, ex * ex + ey * ey);
    let u = Math.min(0.99, Math.max(0.01, ((canvasX - tl.x) * ex + (canvasY - tl.y) * ey) / len2));
    let v = HORIZON_MIN_V;
    if (snapGrid) {
      const worldW = Math.max(1, Number(plane.data.worldWidth) || 10);
      const worldH = Math.max(1, Number(plane.data.worldHeight) || 12);
      u = (Math.floor(u * worldW) + 0.5) / worldW;
      v = Math.max(HORIZON_MIN_V, (Math.floor(v * worldH) + 0.5) / worldH);
    }
    const dest = plane.uvToCanvas(u, v);
    return dest.valid ? { x: dest.x, y: dest.y, u, v, planeId: plane.id } : null;
  }

  const plane = match.plane;
  const worldW = Math.max(1, Number(plane.data.worldWidth) || 10);
  const worldH = Math.max(1, Number(plane.data.worldHeight) || 12);

  let u = match.u;
  let v = match.v;
  let changed = false;

  if (clampHorizon && v < HORIZON_MIN_V) {
    u = Math.min(0.99, Math.max(0.01, u));
    v = HORIZON_MIN_V;
    changed = true;
  }

  if (snapGrid && u >= -0.05 && u <= 1.05 && v >= 0 && v <= 1.05) {
    const cu = Math.min(0.99, Math.max(0.01, u));
    const cv = Math.min(CAMERA_MAX_V, Math.max(HORIZON_MIN_V, v));
    u = (Math.floor(cu * worldW) + 0.5) / worldW;
    v = Math.max(HORIZON_MIN_V, (Math.floor(cv * worldH) + 0.5) / worldH);
    changed = true;
  }

  if (!changed) return null;

  const dest = plane.uvToCanvas(u, v);
  if (!dest.valid) return null;
  return { x: dest.x, y: dest.y, u, v, planeId: plane.id };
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
    // capture: true so perspective WASD intercepts BEFORE foundry's flat 2d grid step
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
      const updates = [];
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
          duSquares: du,
          dvSquares: dv,
          compiledPlanes: stage.planes,
          preferredPlaneId: cutout?.lastPlaneId,
          clampToPlane: stage.config.navigation?.clampToPlane !== false
        });
        if (!res) continue;

        const patch = {
          _id: token.id,
          x: Math.round(res.x - (token.w || 100) * 0.5),
          y: Math.round(res.y - (token.h || 100) * 0.5)
        };
        if (res.autoSnapElevation && Math.abs(res.floorElevation - (Number(token.document.elevation) || 0)) >= 0.2) {
          patch.elevation = Math.round(res.floorElevation * 10) / 10;
        }
        updates.push(patch);
      }

      if (updates.length > 0 && canvas?.scene) {
        await canvas.scene.updateEmbeddedDocuments("Token", updates, { stagecraftNav: true });
      }
    } finally {
      this._moving = false;
    }
  }

  // yeet token straight to target depth (0=near, 1=horizon) or u (0..1)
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

    const targetU = u !== null ? Math.min(0.99, Math.max(0.01, Number(u))) : Math.min(0.99, Math.max(0.01, match?.u ?? 0.5));
    const targetV = depth !== null
      ? Math.min(CAMERA_MAX_V, Math.max(HORIZON_MIN_V, 1 - Number(depth)))
      : Math.min(CAMERA_MAX_V, Math.max(HORIZON_MIN_V, match?.v ?? 0.5));

    const pt = plane.uvToCanvas(targetU, targetV);
    if (!pt.valid) return false;

    const patch = {
      x: Math.round(pt.x - (token.w || 100) * 0.5),
      y: Math.round(pt.y - (token.h || 100) * 0.5)
    };
    if (elevation !== null) {
      patch.elevation = Number(elevation);
    } else if (plane.data.autoSnapElevation && Math.abs((plane.data.slopeEndElevation ?? 0) - (plane.data.baseElevation ?? 0)) > 0.01) {
      patch.elevation = Math.round(plane.getFloorElevationAtUV(targetU, targetV) * 10) / 10;
    }

    await token.document.update(patch, { stagecraftNav: true });
    return true;
  }
}
