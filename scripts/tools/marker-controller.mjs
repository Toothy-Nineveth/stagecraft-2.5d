import { EDITOR_MODES } from "../core/constants.mjs";
import { getTacticalMarkers, saveTacticalMarkers } from "../core/scene-data.mjs";
import { deepCloneSafe, getDialogV2, getSceneRect } from "../core/foundry-compat.mjs";
import { resolveTokenPlane } from "../math/plane-solver.mjs";
import { clampCanvasPointToPlayable } from "./plane-navigation.mjs";

const HANDLE_HIT_SCREEN_PX = 18;

export function getMarkerTipUV(marker, plane) {
  const worldW = Math.max(0.5, Number(plane?.data?.worldWidth) || 10);
  const worldH = Math.max(0.5, Number(plane?.data?.worldHeight) || 12);
  const u = Number(marker.u) ?? 0.5;
  const v = Number(marker.v) ?? 0.5;
  const rSq = Math.max(0.25, Number(marker.radiusSquares) || 2);
  const tipDist = marker.shape === "rect" ? rSq * 0.5 : rSq;
  const rad = ((Number(marker.angleDeg) || 0) * Math.PI) / 180;
  return {
    u: u + (Math.cos(rad) * tipDist) / worldW,
    v: v + (Math.sin(rad) * tipDist) / worldH
  };
}

export function applyMarkerTipDrag(marker, tipU, tipV, plane, snapHalfSquare = false) {
  const worldW = Math.max(0.5, Number(plane?.data?.worldWidth) || 10);
  const worldH = Math.max(0.5, Number(plane?.data?.worldHeight) || 12);
  const dxSq = (tipU - (Number(marker.u) ?? 0.5)) * worldW;
  const dySq = (tipV - (Number(marker.v) ?? 0.5)) * worldH;
  const rawDist = Math.hypot(dxSq, dySq);
  let rSq = marker.shape === "rect" ? rawDist * 2 : rawDist;
  if (snapHalfSquare) rSq = Math.round(rSq * 2) / 2;
  marker.radiusSquares = Math.max(0.5, Number(rSq.toFixed(2)));
  let deg = (Math.atan2(dySq, dxSq) * 180) / Math.PI;
  if (snapHalfSquare) deg = Math.round(deg / 5) * 5;
  marker.angleDeg = Math.round(((deg % 360) + 360) % 360);
  return marker;
}

export function formatMarkerDistanceLabel(marker, gridDistance = 5, gridUnits = "ft") {
  const gDist = Math.max(0.5, Number(gridDistance) || 5);
  const units = gridUnits || "ft";
  const fmt = (val) => {
    const r = Math.round(val * 10) / 10;
    return Number.isInteger(r) ? String(r) : r.toFixed(1);
  };
  const dist = Math.max(0.25, Number(marker.radiusSquares) || 2) * gDist;

  if (marker.shape === "cone") {
    const coneAng = Math.round(Number(marker.coneAngleDeg) || 53);
    return `${fmt(dist)} ${units} · ${coneAng}°`;
  }
  if (marker.shape === "rect") {
    return `${fmt(dist)} × ${fmt(dist)} ${units}`;
  }
  if (marker.shape === "ray") {
    const width = Math.max(0.25, Number(marker.widthSquares) || 1) * gDist;
    return `${fmt(dist)} × ${fmt(width)} ${units}`;
  }
  return `${fmt(dist)} ${units}`;
}

export function openMarkerConfigDialog(marker, { onSave, onDelete } = {}) {
  const DialogV2 = getDialogV2();
  if (!DialogV2) return;

  const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
  const units = canvas?.scene?.grid?.units || "ft";
  const distVal = Math.round((Number(marker.radiusSquares) || 2) * gridDist * 10) / 10;
  const widthVal = Math.round((Number(marker.widthSquares) || 1) * gridDist * 10) / 10;
  const angleVal = Math.round(Number(marker.angleDeg) || 0);
  const coneVal = Math.round(Number(marker.coneAngleDeg) || 53);
  const fillVal = Number(marker.fillAlpha ?? 0.28).toFixed(2);
  const showLabel = marker.showLabel !== false;
  const shape = marker.shape || "circle";

  const content = `
    <div class="stagecraft-card" style="border:0;background:transparent;padding:0.2rem 0;">
      <div class="stagecraft-grid-2">
        <label class="stagecraft-mini-field">
          <span>Shape</span>
          <select name="shape">
            <option value="circle" ${shape === "circle" ? "selected" : ""}>Circle</option>
            <option value="cone" ${shape === "cone" ? "selected" : ""}>Cone</option>
            <option value="rect" ${shape === "rect" ? "selected" : ""}>Square</option>
            <option value="ray" ${shape === "ray" ? "selected" : ""}>Ray / Line</option>
          </select>
        </label>
        <label class="stagecraft-mini-field">
          <span>Distance (${units})</span>
          <input type="number" name="distance" min="1" step="${gridDist}" value="${distVal}">
        </label>
        <label class="stagecraft-mini-field">
          <span>Direction (°)</span>
          <input type="number" name="angleDeg" step="5" value="${angleVal}">
        </label>
        <label class="stagecraft-mini-field">
          <span>Width (${units})</span>
          <input type="number" name="width" min="1" step="${gridDist}" value="${widthVal}">
        </label>
        <label class="stagecraft-mini-field">
          <span>Cone Angle (°)</span>
          <input type="number" name="coneAngleDeg" min="10" max="180" step="5" value="${coneVal}">
        </label>
        <label class="stagecraft-mini-field">
          <span>Opacity</span>
          <input type="number" name="fillAlpha" min="0.05" max="0.9" step="0.05" value="${fillVal}">
        </label>
      </div>
      <div class="stagecraft-row-inline">
        <span class="stagecraft-mini-label">Color</span>
        <input type="color" name="color" value="${marker.color || "#f97316"}">
        <label class="stagecraft-check-pill">
          <input type="checkbox" name="showLabel" ${showLabel ? "checked" : ""}>
          <span>Distance Label</span>
        </label>
      </div>
    </div>
  `;

  new DialogV2({
    window: { title: "Area Marker", icon: "fa-solid fa-draw-polygon" },
    classes: ["stagecraft-app"],
    content,
    buttons: [
      {
        action: "save",
        label: "Save",
        icon: "fa-solid fa-check",
        default: true,
        callback: async (_ev, _btn, dialog) => {
          const el = dialog.element;
          const next = deepCloneSafe(marker);
          next.shape = el.querySelector('[name="shape"]')?.value || next.shape;
          const d = Number(el.querySelector('[name="distance"]')?.value);
          if (Number.isFinite(d) && d > 0) next.radiusSquares = Number((d / gridDist).toFixed(2));
          const w = Number(el.querySelector('[name="width"]')?.value);
          if (Number.isFinite(w) && w > 0) next.widthSquares = Number((w / gridDist).toFixed(2));
          const ang = Number(el.querySelector('[name="angleDeg"]')?.value);
          if (Number.isFinite(ang)) next.angleDeg = Math.round(((ang % 360) + 360) % 360);
          const cone = Number(el.querySelector('[name="coneAngleDeg"]')?.value);
          if (Number.isFinite(cone)) next.coneAngleDeg = Math.min(180, Math.max(10, cone));
          const alpha = Number(el.querySelector('[name="fillAlpha"]')?.value);
          if (Number.isFinite(alpha)) next.fillAlpha = Math.min(0.9, Math.max(0.05, alpha));
          next.color = el.querySelector('[name="color"]')?.value || next.color;
          next.showLabel = Boolean(el.querySelector('[name="showLabel"]')?.checked);
          await onSave?.(next);
        }
      },
      {
        action: "delete",
        label: "Delete",
        icon: "fa-solid fa-trash-can",
        callback: async () => {
          await onDelete?.(marker.id);
        }
      }
    ]
  }).render({ force: true });
}

function clientToCanvasCoords(clientX, clientY) {
  if (typeof canvas?.canvasCoordinatesFromClient === "function") {
    return canvas.canvasCoordinatesFromClient({ x: clientX, y: clientY });
  }
  const view = canvas?.app?.view ?? (typeof document !== "undefined" ? document.getElementById("board") : null);
  const rect = view?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
  if (canvas?.stage?.worldTransform) {
    const local = canvas.stage.worldTransform.applyInverse(new PIXI.Point(clientX - rect.left, clientY - rect.top));
    return { x: local.x, y: local.y };
  }
  return { x: clientX - rect.left, y: clientY - rect.top };
}

function getCanvasZoom() {
  return Math.max(0.15, Number(canvas?.stage?.scale?.x) || 1);
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el.isContentEditable);
}

export class MarkerInteractionController {
  constructor(controller) {
    this.controller = controller;
    this.hoveredMarkerId = null;
    this.selectedMarkerId = null;
    this.transientMarkers = null;

    this._boardEl = null;
    this._attached = false;
    this._drag = null;
    this._wheelSaveTimer = null;

    this._onPointerDown = this._handlePointerDown.bind(this);
    this._onPointerMove = this._handlePointerMove.bind(this);
    this._onPointerUp = this._handlePointerUp.bind(this);
    this._onDblClick = this._handleDblClick.bind(this);
    this._onContextMenu = this._handleContextMenu.bind(this);
    this._onWheel = this._handleWheel.bind(this);
    this._onKeyDown = this._handleKeyDown.bind(this);
  }

  attach() {
    this.detach();
    if (typeof document === "undefined") return;
    this._boardEl = document.getElementById("board") ?? canvas?.app?.view ?? null;
    if (!this._boardEl) return;

    this._boardEl.addEventListener("pointerdown", this._onPointerDown, { capture: true });
    this._boardEl.addEventListener("dblclick", this._onDblClick, { capture: true });
    this._boardEl.addEventListener("contextmenu", this._onContextMenu, { capture: true });
    this._boardEl.addEventListener("wheel", this._onWheel, { capture: true, passive: false });
    window.addEventListener("pointermove", this._onPointerMove, { capture: true });
    window.addEventListener("pointerup", this._onPointerUp, { capture: true });
    window.addEventListener("pointercancel", this._onPointerUp, { capture: true });
    window.addEventListener("keydown", this._onKeyDown);
    this._attached = true;
  }

  detach() {
    if (!this._attached) return;
    clearTimeout(this._wheelSaveTimer);
    if (this._boardEl) {
      this._boardEl.removeEventListener("pointerdown", this._onPointerDown, { capture: true });
      this._boardEl.removeEventListener("dblclick", this._onDblClick, { capture: true });
      this._boardEl.removeEventListener("contextmenu", this._onContextMenu, { capture: true });
      this._boardEl.removeEventListener("wheel", this._onWheel, { capture: true });
      this._boardEl.style.cursor = "";
      this._boardEl = null;
    }
    window.removeEventListener("pointermove", this._onPointerMove, { capture: true });
    window.removeEventListener("pointerup", this._onPointerUp, { capture: true });
    window.removeEventListener("pointercancel", this._onPointerUp, { capture: true });
    window.removeEventListener("keydown", this._onKeyDown);
    this._attached = false;
    this._drag = null;
    this.transientMarkers = null;
    this.hoveredMarkerId = null;
    this.selectedMarkerId = null;
  }

  getMarkersForRender() {
    return this.transientMarkers ?? getTacticalMarkers(canvas?.scene);
  }

  _isInteractiveActive() {
    const stage = this.controller.stageRenderer;
    if (!stage?._stageActive || !stage.config?.enabled) return false;
    if (this.controller.canvasEditor?.mode && this.controller.canvasEditor.mode !== EDITOR_MODES.NONE) return false;
    return true;
  }

  _hitTest(canvasPos) {
    const stage = this.controller.stageRenderer;
    const markers = this.getMarkersForRender();
    if (!markers.length || !stage?.planes?.length) return null;

    const hitRadius = HANDLE_HIT_SCREEN_PX / getCanvasZoom();
    let best = null;
    let bestDist = hitRadius;

    for (let i = markers.length - 1; i >= 0; i--) {
      const m = markers[i];
      const plane = stage.planesById.get(m.planeId) ?? stage.planes[0];
      if (!plane?.valid) continue;

      const tipUV = getMarkerTipUV(m, plane);
      const tipPt = plane.uvToCanvas(tipUV.u, tipUV.v);
      if (tipPt.valid) {
        const dt = Math.hypot(canvasPos.x - tipPt.x, canvasPos.y - tipPt.y);
        if (dt <= bestDist) {
          bestDist = dt;
          best = { marker: m, index: i, plane, part: "tip" };
        }
      }

      const origPt = plane.uvToCanvas(m.u, m.v);
      if (origPt.valid) {
        const d0 = Math.hypot(canvasPos.x - origPt.x, canvasPos.y - origPt.y);
        if (d0 <= bestDist) {
          bestDist = d0;
          best = { marker: m, index: i, plane, part: "origin" };
        }
      }
    }

    return best;
  }

  _handlePointerDown(event) {
    if (event.button !== 0 || !this._isInteractiveActive()) return;
    const pos = clientToCanvasCoords(event.clientX, event.clientY);
    const hit = this._hitTest(pos);

    if (!hit) {
      if (this.selectedMarkerId) {
        this.selectedMarkerId = null;
        this.controller.tacticalProjector?.refresh();
      }
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const list = deepCloneSafe(this.getMarkersForRender());
    this.transientMarkers = list;
    this.selectedMarkerId = hit.marker.id;
    this.hoveredMarkerId = hit.marker.id;

    this._drag = {
      part: hit.part,
      marker: list[hit.index],
      planeId: hit.plane.id
    };

    if (this._boardEl) this._boardEl.style.cursor = "grabbing";
    this._boardEl?.setPointerCapture?.(event.pointerId);
    this.controller.tacticalProjector?.refresh();
  }

  _handlePointerMove(event) {
    if (!this._isInteractiveActive()) return;
    const pos = clientToCanvasCoords(event.clientX, event.clientY);

    if (this._drag) {
      event.preventDefault();
      event.stopPropagation();
      const stage = this.controller.stageRenderer;
      const m = this._drag.marker;

      if (this._drag.part === "origin") {
        const match = resolveTokenPlane(pos.x, pos.y, 0, stage.planes, m.planeId);
        if (match?.plane?.valid) {
          const clampedPt = clampCanvasPointToPlayable({
            x: pos.x,
            y: pos.y,
            plane: match.plane,
            sceneRect: getSceneRect()
          });
          const uv = match.plane.canvasToUV(clampedPt.x, clampedPt.y);
          if (uv.valid) {
            const worldW = Math.max(1, Number(match.plane.data.worldWidth) || 8);
            const worldH = Math.max(1, Number(match.plane.data.worldHeight) || 8);
            let u = uv.u;
            let v = uv.v;
            if (!event.shiftKey) {
              u = Math.round(u * worldW * 2) / (worldW * 2);
              v = Math.round(v * worldH * 2) / (worldH * 2);
            }
            m.planeId = match.planeId;
            m.u = Number(u.toFixed(4));
            m.v = Number(v.toFixed(4));
          }
        }
      } else if (this._drag.part === "tip") {
        const plane = stage.planesById.get(m.planeId) ?? stage.planes[0];
        if (plane?.valid) {
          const uv = plane.canvasToUV(pos.x, pos.y);
          if (uv.valid) {
            applyMarkerTipDrag(m, uv.u, uv.v, plane, !event.shiftKey);
          }
        }
      }

      this.controller.tacticalProjector?.refresh();
      return;
    }

    const hit = this._hitTest(pos);
    const nextHover = hit?.marker?.id ?? null;
    if (this._boardEl) {
      if (hit) this._boardEl.style.cursor = hit.part === "tip" ? "crosshair" : "grab";
      else if (this.hoveredMarkerId) this._boardEl.style.cursor = "";
    }
    if (nextHover !== this.hoveredMarkerId) {
      this.hoveredMarkerId = nextHover;
      this.controller.tacticalProjector?.refresh();
    }
  }

  async _handlePointerUp(event) {
    if (!this._drag) return;
    event.preventDefault();
    event.stopPropagation();

    const toSave = this.transientMarkers;
    this._drag = null;
    this.transientMarkers = null;

    if (this._boardEl) {
      this._boardEl.releasePointerCapture?.(event.pointerId);
      this._boardEl.style.cursor = "";
    }

    if (toSave) {
      await saveTacticalMarkers(toSave, canvas?.scene);
      this.controller.tacticalProjector?.refresh();
      if (this.controller.minimapApp?.rendered) this.controller.minimapApp.render();
    }
  }

  _handleDblClick(event) {
    if (!this._isInteractiveActive()) return;
    const pos = clientToCanvasCoords(event.clientX, event.clientY);
    const hit = this._hitTest(pos);
    if (!hit) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    this.openConfigForMarker(hit.marker);
  }

  openConfigForMarker(marker) {
    openMarkerConfigDialog(marker, {
      onSave: async (updated) => {
        const list = getTacticalMarkers(canvas?.scene).map((m) => (m.id === updated.id ? updated : m));
        await saveTacticalMarkers(list, canvas?.scene);
        this.controller.tacticalProjector?.refresh();
        if (this.controller.minimapApp?.rendered) this.controller.minimapApp.render();
      },
      onDelete: async (id) => {
        await this.deleteMarkerById(id);
      }
    });
  }

  async deleteMarkerById(id) {
    const list = getTacticalMarkers(canvas?.scene).filter((m) => m.id !== id);
    if (this.selectedMarkerId === id) this.selectedMarkerId = null;
    if (this.hoveredMarkerId === id) this.hoveredMarkerId = null;
    await saveTacticalMarkers(list, canvas?.scene);
    this.controller.tacticalProjector?.refresh();
    if (this.controller.minimapApp?.rendered) this.controller.minimapApp.render();
  }

  async _handleContextMenu(event) {
    if (!this._isInteractiveActive()) return;
    const pos = clientToCanvasCoords(event.clientX, event.clientY);
    const hit = this._hitTest(pos);
    if (!hit || hit.part !== "origin") return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    await this.deleteMarkerById(hit.marker.id);
  }

  _handleWheel(event) {
    if (!this._isInteractiveActive() || (!event.shiftKey && !event.ctrlKey)) return;
    const targetId = this.hoveredMarkerId ?? this.selectedMarkerId;
    if (!targetId) return;

    const pos = clientToCanvasCoords(event.clientX, event.clientY);
    const hit = this._hitTest(pos);
    const activeId = hit?.marker?.id ?? (this.selectedMarkerId ? targetId : null);
    if (!activeId) return;

    const list = deepCloneSafe(this.getMarkersForRender());
    const marker = list.find((m) => m.id === activeId);
    if (!marker) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const step = (event.shiftKey && event.ctrlKey) ? 5 : 15;
    const dir = event.deltaY > 0 ? 1 : -1;
    marker.angleDeg = Math.round((((Number(marker.angleDeg) || 0) + dir * step) % 360 + 360) % 360);
    this.transientMarkers = list;
    this.controller.tacticalProjector?.refresh();

    clearTimeout(this._wheelSaveTimer);
    this._wheelSaveTimer = setTimeout(async () => {
      const toSave = this.transientMarkers;
      this.transientMarkers = null;
      if (toSave) {
        await saveTacticalMarkers(toSave, canvas?.scene);
        this.controller.tacticalProjector?.refresh();
      }
    }, 220);
  }

  async _handleKeyDown(event) {
    if (!this._isInteractiveActive() || isTypingTarget(event.target) || isTypingTarget(document.activeElement)) return;
    if (event.key !== "Delete" && event.key !== "Backspace") return;
    const targetId = this.hoveredMarkerId ?? this.selectedMarkerId;
    if (!targetId) return;

    event.preventDefault();
    event.stopPropagation();
    await this.deleteMarkerById(targetId);
  }
}
