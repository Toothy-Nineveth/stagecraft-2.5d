import { FLAG_TACTICAL_MARKERS, MODULE_ID } from "../core/constants.mjs";
import {
  computeMapRatioGridSize,
  createDefaultTacticalMarker,
  getSceneConfig,
  getTacticalMarkers,
  saveSceneConfig,
  saveTacticalMarkers
} from "../core/scene-data.mjs";
import {
  deepCloneSafe,
  getApplicationV2,
  getHandlebarsApplicationMixin,
  getSceneRect,
  isTokenProne
} from "../core/foundry-compat.mjs";
import { compilePlanes, generateTacticalShapeUVs } from "../math/plane-solver.mjs";
import {
  applyMarkerTipDrag,
  formatMarkerDistanceLabel,
  getMarkerTipUV,
  openMarkerConfigDialog
} from "../tools/marker-controller.mjs";
import { clampCanvasPointToPlayable } from "../tools/plane-navigation.mjs";

const ApplicationV2 = getApplicationV2();
const HandlebarsApplicationMixin = getHandlebarsApplicationMixin();

export function computeMinimapWindowSize(sceneRect = null, chromeHeight = 148) {
  const w = Math.max(1, Number(sceneRect?.width) || 1600);
  const h = Math.max(1, Number(sceneRect?.height) || 900);
  const aspect = Math.min(2.8, Math.max(0.45, w / h));
  const pad = 44;
  let canvasW = aspect >= 1 ? 420 : Math.round(360 * aspect);
  let canvasH = Math.round(canvasW / aspect);
  if (canvasH > 400) {
    canvasH = 400;
    canvasW = Math.round(canvasH * aspect);
  }
  canvasW = Math.max(240, Math.min(540, canvasW));
  canvasH = Math.max(180, Math.min(440, canvasH));
  return {
    width: canvasW + pad,
    height: canvasH + pad + chromeHeight,
    aspect
  };
}

function formatAspectBadge(sceneRect) {
  const w = Math.max(1, Math.round(Number(sceneRect?.width) || 1600));
  const h = Math.max(1, Math.round(Number(sceneRect?.height) || 900));
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(w, h);
  const rw = Math.round(w / g);
  const rh = Math.round(h / g);
  if (rw <= 32 && rh <= 32) return `${rw}:${rh}`;
  return `${(w / h).toFixed(2)}:1`;
}

export class StagecraftMinimapApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "stagecraft-25d-minimap",
    classes: ["stagecraft-app", "stagecraft-minimap"],
    window: {
      title: "2.5D Minimap",
      icon: "fa-solid fa-map-location-dot",
      resizable: true,
      minimizable: true
    },
    position: { width: 464, height: 420 },
    actions: {
      setTool: StagecraftMinimapApp._onSetTool,
      setShape: StagecraftMinimapApp._onSetShape,
      syncPlaneRatio: StagecraftMinimapApp._onSyncPlaneRatio,
      clearMarkers: StagecraftMinimapApp._onClearMarkers,
      clearRuler: StagecraftMinimapApp._onClearRuler
    }
  };

  static PARTS = {
    body: { template: "modules/stagecraft-25d/templates/minimap.hbs" }
  };

  constructor(controller, options = {}) {
    super(options);
    this.controller = controller;
    this.activePlaneId = null;
    this.tool = "move";
    this.markerShape = "circle";
    this.markerColor = "#f97316";
    this.snapToGrid = true;

    this._canvasEl = null;
    this._ctx = null;
    this._rafId = null;
    this._draggingTokenId = null;
    this._markerDrag = null;
    this._hoveredMarkerId = null;
    this._rulerWaypoints = [];
    this._markerDraft = null;
    this._hoverUV = null;
    this._renderAbort = null;
    this._sizedSceneId = null;
    this._wheelSaveTimer = null;
    this._wheelMarkers = null;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const planes = getSceneConfig(canvas?.scene).planes ?? [];
    if (!this.activePlaneId || !planes.some((p) => p.id === this.activePlaneId)) {
      this.activePlaneId = planes[0]?.id ?? null;
    }
    const sceneRect = getSceneRect();

    return {
      ...context,
      planes: planes.map((p) => ({ id: p.id, name: p.name, selected: p.id === this.activePlaneId })),
      aspectBadge: formatAspectBadge(sceneRect),
      isMoveTool: this.tool === "move",
      isRulerTool: this.tool === "ruler",
      isMarkerTool: this.tool === "marker",
      isCircle: this.markerShape === "circle",
      isCone: this.markerShape === "cone",
      isRect: this.markerShape === "rect",
      isRay: this.markerShape === "ray",
      markerColor: this.markerColor,
      snapToGrid: this.snapToGrid,
      markerCount: getTacticalMarkers(canvas?.scene).length
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const el = this.element;
    if (!el) return;

    const sceneId = canvas?.scene?.id ?? "default";
    if (this._sizedSceneId !== sceneId) {
      this._sizedSceneId = sceneId;
      const sized = computeMinimapWindowSize(getSceneRect(), this.tool === "marker" ? 186 : 148);
      this.setPosition?.({ width: sized.width, height: sized.height });
    }

    this._renderAbort?.abort();
    this._renderAbort = new AbortController();
    const { signal } = this._renderAbort;

    this._wireToolbarFallback(el, signal);

    this._canvasEl = el.querySelector(".stagecraft-minimap-canvas");
    this._ctx = this._canvasEl?.getContext("2d") ?? null;

    el.querySelector('[name="minimapPlane"]')?.addEventListener("change", (ev) => {
      this.activePlaneId = ev.target.value;
      this._rulerWaypoints = [];
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapRuler(null);
    }, { signal });

    el.querySelector('[name="markerColor"]')?.addEventListener("input", (ev) => {
      this.markerColor = ev.target.value;
    }, { signal });

    el.querySelector('[name="snapToGrid"]')?.addEventListener("change", (ev) => {
      this.snapToGrid = ev.target.checked;
    }, { signal });

    if (this._canvasEl) {
      this._canvasEl.addEventListener("pointerdown", (e) => this._onPointerDown(e), { signal });
      this._canvasEl.addEventListener("pointermove", (e) => this._onPointerMove(e), { signal });
      this._canvasEl.addEventListener("pointerup", (e) => this._onPointerUp(e), { signal });
      this._canvasEl.addEventListener("dblclick", (e) => this._onDblClick(e), { signal });
      this._canvasEl.addEventListener("contextmenu", (e) => this._onContextMenu(e), { signal });
      this._canvasEl.addEventListener("wheel", (e) => this._onWheel(e), { signal, passive: false });
    }

    this._startLoop();
  }

  _wireToolbarFallback(root, signal) {
    if ("focusGroup" in HTMLElement.prototype) return;
    const bar = root.querySelector('[role="toolbar"]');
    if (!bar) return;
    const items = Array.from(bar.querySelectorAll("button"));
    if (!items.length) return;
    items.forEach((b, i) => { b.tabIndex = i === 0 ? 0 : -1; });
    bar.addEventListener("focusin", ({ target }) => {
      if (items.includes(target)) items.forEach((b) => { b.tabIndex = b === target ? 0 : -1; });
    }, { signal });
    bar.addEventListener("keydown", (ev) => {
      const idx = items.indexOf(document.activeElement);
      if (idx === -1) return;
      const rtl = getComputedStyle(bar).direction === "rtl";
      let next = null;
      if (ev.key === "ArrowRight") next = (idx + (rtl ? -1 : 1) + items.length) % items.length;
      else if (ev.key === "ArrowLeft") next = (idx + (rtl ? 1 : -1) + items.length) % items.length;
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = items.length - 1;
      if (next !== null) {
        ev.preventDefault();
        items[next].focus();
      }
    }, { signal });
  }

  async _onClose(options) {
    clearTimeout(this._wheelSaveTimer);
    this._wheelMarkers = null;
    this._renderAbort?.abort();
    this._renderAbort = null;
    this._stopLoop();
    const proj = this.controller.stageRenderer.tacticalProjector;
    proj?.setLiveMinimapRuler(null);
    proj?.setLiveMinimapPreviewMarker(null);
    proj?.setLiveMinimapDragTarget(null);
    return super._onClose(options);
  }

  static _onSetTool(_ev, target) {
    this.tool = target.dataset.tool || "move";
    if (this.tool !== "ruler") {
      this._rulerWaypoints = [];
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapRuler(null);
    }
    this.render();
  }

  static _onSetShape(_ev, target) {
    this.markerShape = target.dataset.shape || "circle";
    this.tool = "marker";
    this.render();
  }

  static async _onSyncPlaneRatio() {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    const plane = cfg.planes.find((p) => p.id === this.activePlaneId) ?? cfg.planes[0];
    if (!plane) return;
    const maxAxis = Math.max(8, Number(plane.worldWidth) || 16, Number(plane.worldHeight) || 12);
    const sized = computeMapRatioGridSize(getSceneRect(), maxAxis);
    plane.worldWidth = sized.worldWidth;
    plane.worldHeight = sized.worldHeight;
    await saveSceneConfig(cfg, canvas.scene);
    const win = computeMinimapWindowSize(getSceneRect(), this.tool === "marker" ? 186 : 148);
    this.setPosition?.({ width: win.width, height: win.height });
    this.render();
  }

  static async _onClearMarkers() {
    await saveTacticalMarkers([], canvas?.scene);
    this.controller.stageRenderer.tacticalProjector?.refresh();
    this.render();
  }

  static _onClearRuler() {
    this._rulerWaypoints = [];
    this.controller.stageRenderer.tacticalProjector?.setLiveMinimapRuler(null);
  }

  _startLoop() {
    this._stopLoop();
    const step = () => {
      this._draw();
      this._rafId = requestAnimationFrame(step);
    };
    this._rafId = requestAnimationFrame(step);
  }

  _stopLoop() {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  _getActiveCompiledPlane() {
    const stage = this.controller.stageRenderer;
    if (stage?.planesById?.has(this.activePlaneId)) return stage.planesById.get(this.activePlaneId);
    if (stage?.planes?.[0]) return stage.planes[0];
    const compiled = compilePlanes(getSceneConfig(canvas?.scene), canvas?.grid?.size || 100);
    return compiled.find((p) => p.id === this.activePlaneId) ?? compiled[0] ?? null;
  }

  _getWorldWindow(plane, sceneRect) {
    if (!plane?.valid || !plane.unbounded) {
      return { uMin: 0, uMax: 1, vMin: 0, vMax: 1, frustumUV: null };
    }
    const poly = plane.getVisibleGroundPolygon(sceneRect, Math.max(plane.horizonMarginPx, 40));
    const frustumUV = [];
    let uMin = 0, uMax = 1, vMin = 0, vMax = 1;
    for (const pt of poly) {
      const uv = plane.canvasToUV(pt.x, pt.y);
      if (!uv.valid) continue;
      const cu = Math.min(4.5, Math.max(-3.5, uv.u));
      const cv = Math.min(2.5, Math.max(-3.5, uv.v));
      frustumUV.push({ u: cu, v: cv });
      if (cu < uMin) uMin = cu;
      if (cu > uMax) uMax = cu;
      if (cv < vMin) vMin = cv;
      if (cv > vMax) vMax = cv;
    }
    const padU = Math.max(0.08, (uMax - uMin) * 0.04);
    const padV = Math.max(0.08, (vMax - vMin) * 0.04);
    return {
      uMin: uMin - padU,
      uMax: uMax + padU,
      vMin: vMin - padV,
      vMax: vMax + padV,
      frustumUV: frustumUV.length >= 3 ? frustumUV : null
    };
  }

  _uvToPixel(u, v, vp) {
    return {
      x: vp.x + ((u - vp.uMin) / Math.max(0.001, vp.uMax - vp.uMin)) * vp.w,
      y: vp.y + ((v - vp.vMin) / Math.max(0.001, vp.vMax - vp.vMin)) * vp.h
    };
  }

  _getViewportRect(plane) {
    const c = this._canvasEl;
    const rect = getSceneRect();
    const mapAspect = Math.min(3.2, Math.max(0.32, (Number(rect.width) || 1600) / Math.max(1, Number(rect.height) || 900)));
    const win = this._getWorldWindow(plane, rect);
    if (!c || !plane) {
      return { x: 20, y: 20, w: 300, h: Math.round(300 / mapAspect), worldW: 8, worldH: 6, mapAspect, ...win };
    }

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const padX = 20 * dpr;
    const padY = 24 * dpr;
    const availW = Math.max(40, c.width - padX * 2);
    const availH = Math.max(40, c.height - padY * 2);

    let w = availW;
    let h = w / mapAspect;
    if (h > availH) {
      h = availH;
      w = h * mapAspect;
    }

    const worldW = Math.max(1, Number(plane.data.worldWidth) || 8);
    const worldH = Math.max(1, Number(plane.data.worldHeight) || 6);
    return { x: (c.width - w) * 0.5, y: (c.height - h) * 0.5, w, h, worldW, worldH, mapAspect, ...win };
  }

  _eventToCanvasPixel(event) {
    const rect = this._canvasEl.getBoundingClientRect();
    return {
      px: (event.clientX - rect.left) * (this._canvasEl.width / Math.max(1, rect.width)),
      py: (event.clientY - rect.top) * (this._canvasEl.height / Math.max(1, rect.height))
    };
  }

  _eventToUV(event, plane, allowSnap = true) {
    const { px, py } = this._eventToCanvasPixel(event);
    const vp = this._getViewportRect(plane);
    let u = vp.uMin + ((px - vp.x) / vp.w) * (vp.uMax - vp.uMin);
    let v = vp.vMin + ((py - vp.y) / vp.h) * (vp.vMax - vp.vMin);

    if (allowSnap && this.snapToGrid && !event.shiftKey) {
      u = Math.round(u * vp.worldW * 2) / (vp.worldW * 2);
      v = Math.round(v * vp.worldH * 2) / (vp.worldH * 2);
    }

    return {
      u: Math.min(vp.uMax, Math.max(vp.uMin, u)),
      v: Math.min(vp.vMax, Math.max(vp.vMin, v))
    };
  }

  _getCurrentMarkers() {
    if (this._markerDrag?.list) return this._markerDrag.list;
    if (this._wheelMarkers) return this._wheelMarkers;
    if (this.controller.markerController?.transientMarkers) return this.controller.markerController.transientMarkers;
    const raw = canvas?.scene?.getFlag?.(MODULE_ID, FLAG_TACTICAL_MARKERS);
    return Array.isArray(raw) ? raw : [];
  }

  _findMarkerHandleAtPixel(px, py, plane) {
    const vp = this._getViewportRect(plane);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const hitR = 14 * dpr;
    const markers = this._getCurrentMarkers();

    let best = null;
    let bestDist = hitR;

    for (let i = markers.length - 1; i >= 0; i--) {
      const m = markers[i];
      if (m.planeId && m.planeId !== plane.id) continue;

      const tipUV = getMarkerTipUV(m, plane);
      const tPos = this._uvToPixel(tipUV.u, tipUV.v, vp);
      const dt = Math.hypot(px - tPos.x, py - tPos.y);
      if (dt <= bestDist) {
        bestDist = dt;
        best = { marker: m, index: i, part: "tip" };
      }

      const oPos = this._uvToPixel(Number(m.u) ?? 0.5, Number(m.v) ?? 0.5, vp);
      const d0 = Math.hypot(px - oPos.x, py - oPos.y);
      if (d0 <= bestDist) {
        bestDist = d0;
        best = { marker: m, index: i, part: "origin" };
      }
    }

    return best;
  }

  _findTokenAtPixel(px, py, plane) {
    const vp = this._getViewportRect(plane);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let best = null;
    let bestDist = 16 * dpr;

    for (const token of canvas?.tokens?.placeables ?? []) {
      if (!token.visible) continue;
      const uv = plane.canvasToUV(token.x + (token.w || 100) * 0.5, token.y + (token.h || 100) * 0.5);
      if (!uv.valid) continue;
      const pos = this._uvToPixel(uv.u, uv.v, vp);
      const d = Math.hypot(pos.x - px, pos.y - py);
      if (d < bestDist) { bestDist = d; best = token; }
    }
    return best;
  }

  _onPointerDown(event) {
    if (event.button !== 0) return;
    const plane = this._getActiveCompiledPlane();
    if (!plane) return;

    this._canvasEl.setPointerCapture?.(event.pointerId);
    const { px, py } = this._eventToCanvasPixel(event);

    if (this.tool === "move" || this.tool === "marker") {
      if (this.tool === "move") {
        const tok = this._findTokenAtPixel(px, py, plane);
        if (tok?.isOwner) {
          tok.control({ releaseOthers: !event.shiftKey });
          this._draggingTokenId = tok.id;
          return;
        }
      }

      const mHit = this._findMarkerHandleAtPixel(px, py, plane);
      if (mHit) {
        const list = deepCloneSafe(getTacticalMarkers(canvas?.scene));
        const target = list.find((m) => m.id === mHit.marker.id);
        if (target) {
          this._markerDrag = { list, marker: target, part: mHit.part };
          this._hoveredMarkerId = target.id;
          this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(target);
          return;
        }
      }
    }

    const pt = this._eventToUV(event, plane, this.tool !== "move");

    if (this.tool === "ruler") {
      if (!this._rulerWaypoints.length || !event.shiftKey) {
        this._rulerWaypoints = [{ u: pt.u, v: pt.v }, { u: pt.u, v: pt.v }];
      } else {
        this._rulerWaypoints.push({ u: pt.u, v: pt.v });
      }
      this._pushLiveRuler(plane);
      return;
    }

    if (this.tool === "marker") {
      this._markerDraft = createDefaultTacticalMarker({
        planeId: plane.id,
        shape: this.markerShape,
        u: pt.u,
        v: pt.v,
        radiusSquares: 1.5,
        angleDeg: 0,
        color: this.markerColor
      });
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(this._markerDraft);
    }
  }

  _onPointerMove(event) {
    const plane = this._getActiveCompiledPlane();
    if (!plane) return;
    const { px, py } = this._eventToCanvasPixel(event);
    const pt = this._eventToUV(event, plane, this.tool !== "move" || Boolean(this._markerDrag));
    this._hoverUV = pt;

    if (this._markerDrag) {
      const m = this._markerDrag.marker;
      if (this._markerDrag.part === "origin") {
        m.u = Number(pt.u.toFixed(4));
        m.v = Number(pt.v.toFixed(4));
      } else {
        applyMarkerTipDrag(m, pt.u, pt.v, plane, this.snapToGrid && !event.shiftKey);
      }
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(m);
      return;
    }

    if (this.tool === "move" && this._draggingTokenId) {
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapDragTarget({ planeId: plane.id, u: pt.u, v: pt.v });
      return;
    }

    if (this.tool === "ruler" && this._rulerWaypoints.length >= 2 && event.buttons === 1) {
      this._rulerWaypoints[this._rulerWaypoints.length - 1] = { u: pt.u, v: pt.v };
      this._pushLiveRuler(plane);
      return;
    }

    if (this.tool === "marker" && this._markerDraft && event.buttons === 1) {
      applyMarkerTipDrag(this._markerDraft, pt.u, pt.v, plane, this.snapToGrid && !event.shiftKey);
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(this._markerDraft);
      return;
    }

    const hit = this._findMarkerHandleAtPixel(px, py, plane);
    this._hoveredMarkerId = hit?.marker?.id ?? null;
    if (this._canvasEl) {
      if (hit) this._canvasEl.style.cursor = hit.part === "tip" ? "crosshair" : "grab";
      else if (this.tool === "move" && this._findTokenAtPixel(px, py, plane)) this._canvasEl.style.cursor = "grab";
      else this._canvasEl.style.cursor = this.tool === "move" ? "default" : "crosshair";
    }
  }

  async _onPointerUp(event) {
    const plane = this._getActiveCompiledPlane();
    if (!plane) return;

    if (this._markerDrag) {
      const toSave = this._markerDrag.list;
      this._markerDrag = null;
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(null);
      await saveTacticalMarkers(toSave, canvas?.scene);
      this.controller.stageRenderer.tacticalProjector?.refresh();
      return;
    }

    const pt = this._eventToUV(event, plane, this.tool !== "move");

    if (this.tool === "move" && this._draggingTokenId) {
      const token = canvas?.tokens?.get(this._draggingTokenId);
      this._draggingTokenId = null;
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapDragTarget(null);
      if (token?.isOwner) {
        const rawTarget = plane.uvToCanvas(pt.u, pt.v);
        if (rawTarget.valid) {
          const safe = clampCanvasPointToPlayable({ x: rawTarget.x, y: rawTarget.y, plane, sceneRect: getSceneRect() });
          const update = { x: Math.round(safe.x - (token.w || 100) * 0.5), y: Math.round(safe.y - (token.h || 100) * 0.5) };
          if (plane.data.autoSnapElevation) update.elevation = Math.round(plane.getFloorElevationAtUV(pt.u, pt.v) * 10) / 10;
          await token.document.update(update);
        }
      }
      return;
    }

    if (this.tool === "marker" && this._markerDraft) {
      const finished = this._markerDraft;
      this._markerDraft = null;
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(null);
      const markers = getTacticalMarkers(canvas?.scene);
      markers.push(finished);
      await saveTacticalMarkers(markers, canvas?.scene);
      this.controller.stageRenderer.tacticalProjector?.refresh();
      this.render();
    }
  }

  _onDblClick(event) {
    const plane = this._getActiveCompiledPlane();
    if (!plane) return;
    const { px, py } = this._eventToCanvasPixel(event);
    const hit = this._findMarkerHandleAtPixel(px, py, plane);
    if (!hit) return;

    event.preventDefault();
    openMarkerConfigDialog(hit.marker, {
      onSave: async (updated) => {
        const list = getTacticalMarkers(canvas?.scene).map((m) => (m.id === updated.id ? updated : m));
        await saveTacticalMarkers(list, canvas?.scene);
        this.controller.stageRenderer.tacticalProjector?.refresh();
        this.render();
      },
      onDelete: async (id) => {
        const list = getTacticalMarkers(canvas?.scene).filter((m) => m.id !== id);
        await saveTacticalMarkers(list, canvas?.scene);
        this.controller.stageRenderer.tacticalProjector?.refresh();
        this.render();
      }
    });
  }

  _onWheel(event) {
    const plane = this._getActiveCompiledPlane();
    if (!plane) return;
    const { px, py } = this._eventToCanvasPixel(event);
    const hit = this._findMarkerHandleAtPixel(px, py, plane);
    if (!hit) return;

    event.preventDefault();
    const list = this._wheelMarkers ?? deepCloneSafe(getTacticalMarkers(canvas?.scene));
    const target = list.find((m) => m.id === hit.marker.id);
    if (!target) return;

    const step = event.shiftKey ? 5 : 15;
    const dir = event.deltaY > 0 ? 1 : -1;
    target.angleDeg = Math.round((((Number(target.angleDeg) || 0) + dir * step) % 360 + 360) % 360);
    this._wheelMarkers = list;
    this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(target);

    clearTimeout(this._wheelSaveTimer);
    this._wheelSaveTimer = setTimeout(async () => {
      const toSave = this._wheelMarkers;
      this._wheelMarkers = null;
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(null);
      if (toSave) {
        await saveTacticalMarkers(toSave, canvas?.scene);
        this.controller.stageRenderer.tacticalProjector?.refresh();
      }
    }, 160);
  }

  async _onContextMenu(event) {
    event.preventDefault();
    const plane = this._getActiveCompiledPlane();
    if (!plane) return;

    if (this.tool === "ruler" && this._rulerWaypoints.length >= 2) {
      const pt = this._eventToUV(event, plane);
      this._rulerWaypoints.push({ u: pt.u, v: pt.v });
      this._pushLiveRuler(plane);
      return;
    }

    const { px, py } = this._eventToCanvasPixel(event);
    const hit = this._findMarkerHandleAtPixel(px, py, plane);
    if (hit) {
      const markers = getTacticalMarkers(canvas?.scene).filter((m) => m.id !== hit.marker.id);
      await saveTacticalMarkers(markers, canvas?.scene);
      this.controller.stageRenderer.tacticalProjector?.refresh();
      this.render();
    }
  }

  _computeRulerLabel(plane) {
    if (this._rulerWaypoints.length < 2) return "";
    let totalSq = 0;
    for (let i = 1; i < this._rulerWaypoints.length; i++) {
      const a = this._rulerWaypoints[i - 1], b = this._rulerWaypoints[i];
      totalSq += plane.distanceInSquares(a.u, a.v, b.u, b.v);
    }
    const gridDist = Number(canvas?.scene?.grid?.distance) || 5;
    const units = canvas?.scene?.grid?.units || "ft";
    return `${Math.round(totalSq * gridDist)} ${units}`;
  }

  _pushLiveRuler(plane) {
    const proj = this.controller.stageRenderer.tacticalProjector;
    if (!proj) return;
    proj.setLiveMinimapRuler(
      this._rulerWaypoints.length >= 2
        ? { planeId: plane.id, waypoints: this._rulerWaypoints, label: this._computeRulerLabel(plane) }
        : null
    );
  }

  _draw() {
    const c = this._canvasEl, ctx = this._ctx;
    if (!c || !ctx) return;

    const rect = c.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const tw = Math.max(200, Math.round(rect.width * dpr));
    const th = Math.max(150, Math.round(rect.height * dpr));
    if (c.width !== tw || c.height !== th) { c.width = tw; c.height = th; }

    ctx.fillStyle = "#0b1120";
    ctx.fillRect(0, 0, c.width, c.height);

    const plane = this._getActiveCompiledPlane();
    if (!plane) return;

    const vp = this._getViewportRect(plane);
    ctx.fillStyle = "#162033";
    ctx.fillRect(vp.x, vp.y, vp.w, vp.h);

    ctx.save();
    ctx.beginPath();
    ctx.rect(vp.x, vp.y, vp.w, vp.h);
    ctx.clip();

    if (vp.frustumUV) {
      ctx.beginPath();
      const f0 = this._uvToPixel(vp.frustumUV[0].u, vp.frustumUV[0].v, vp);
      ctx.moveTo(f0.x, f0.y);
      for (let i = 1; i < vp.frustumUV.length; i++) {
        const fp = this._uvToPixel(vp.frustumUV[i].u, vp.frustumUV[i].v, vp);
        ctx.lineTo(fp.x, fp.y);
      }
      ctx.closePath();
      ctx.fillStyle = "rgba(56, 189, 248, 0.08)";
      ctx.fill();
      ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
      ctx.lineWidth = 1.2 * dpr;
      ctx.stroke();
    }

    const cols = Math.max(1, Math.round(vp.worldW));
    const rows = Math.max(1, Math.round(vp.worldH));
    const iuStart = Math.floor(vp.uMin * cols);
    const iuEnd = Math.ceil(vp.uMax * cols);
    const ivStart = Math.floor(vp.vMin * rows);
    const ivEnd = Math.ceil(vp.vMax * rows);
    const uStep = Math.max(1, Math.ceil((iuEnd - iuStart) / 36));
    const vStep = Math.max(1, Math.ceil((ivEnd - ivStart) / 36));

    ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
    ctx.lineWidth = dpr;
    ctx.beginPath();
    for (let iu = Math.floor(iuStart / uStep) * uStep; iu <= iuEnd; iu += uStep) {
      const p = this._uvToPixel(iu / cols, vp.vMin, vp);
      ctx.moveTo(p.x, vp.y); ctx.lineTo(p.x, vp.y + vp.h);
    }
    for (let iv = Math.floor(ivStart / vStep) * vStep; iv <= ivEnd; iv += vStep) {
      const p = this._uvToPixel(vp.uMin, iv / rows, vp);
      ctx.moveTo(vp.x, p.y); ctx.lineTo(vp.x + vp.w, p.y);
    }
    ctx.stroke();

    const calTL = this._uvToPixel(0, 0, vp);
    const calBR = this._uvToPixel(1, 1, vp);
    ctx.strokeStyle = "rgba(251, 191, 36, 0.45)";
    ctx.lineWidth = 1.2 * dpr;
    ctx.strokeRect(calTL.x, calTL.y, calBR.x - calTL.x, calBR.y - calTL.y);

    if (Array.isArray(plane.data.walkablePolygon) && plane.data.walkablePolygon.length >= 3) {
      const wpPts = plane.data.walkablePolygon
        .map((p) => plane.canvasToUV(p.x, p.y))
        .filter((uv) => uv.valid)
        .map((uv) => this._uvToPixel(uv.u, uv.v, vp));
      if (wpPts.length >= 3) {
        ctx.beginPath();
        ctx.moveTo(wpPts[0].x, wpPts[0].y);
        for (let i = 1; i < wpPts.length; i++) ctx.lineTo(wpPts[i].x, wpPts[i].y);
        ctx.closePath();
        ctx.fillStyle = "rgba(74, 222, 128, 0.1)";
        ctx.fill();
        ctx.strokeStyle = "rgba(74, 222, 128, 0.8)";
        ctx.lineWidth = 1.6 * dpr;
        ctx.stroke();
      }
    }

    const config = this.controller.stageRenderer?.config ?? getSceneConfig(canvas?.scene);
    ctx.save();
    ctx.setLineDash([5 * dpr, 4 * dpr]);
    for (const m of config.occlusionMasks ?? []) {
      if (!m.enabled || (m.planeId && m.planeId !== plane.id)) continue;
      const mp = this._uvToPixel(0.5, Number(m.depthV) || 0.5, vp);
      ctx.strokeStyle = "rgba(244, 63, 94, 0.78)";
      ctx.lineWidth = 1.5 * dpr;
      ctx.beginPath(); ctx.moveTo(vp.x, mp.y); ctx.lineTo(vp.x + vp.w, mp.y); ctx.stroke();
    }
    ctx.restore();

    const uSpan = Math.max(0.001, vp.uMax - vp.uMin);
    for (const light of config.planeLights ?? []) {
      if (!light.enabled || (light.planeId && light.planeId !== plane.id)) continue;
      const lp = this._uvToPixel(Number(light.u) ?? 0.5, Number(light.v) ?? 0.5, vp);
      ctx.beginPath();
      ctx.arc(lp.x, lp.y, Math.max(6, ((Number(light.radius) || 0.34) / uSpan) * vp.w), 0, Math.PI * 2);
      ctx.fillStyle = light.isDarkness ? "rgba(30, 27, 75, 0.38)" : "rgba(251, 191, 36, 0.14)";
      ctx.fill();
      ctx.strokeStyle = light.isDarkness ? "#818cf8" : (light.color || "#ffb454");
      ctx.lineWidth = dpr;
      ctx.stroke();
    }

    const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
    const gridUnits = canvas?.scene?.grid?.units || "ft";
    const markers = [...this._getCurrentMarkers()];
    if (this._markerDraft) markers.push(this._markerDraft);

    for (const marker of markers) {
      if (marker.planeId && marker.planeId !== plane.id) continue;
      const uvs = generateTacticalShapeUVs(marker, plane);
      if (uvs.length < 3) continue;

      const isActive = marker === this._markerDraft
        || marker.id === this._hoveredMarkerId
        || marker.id === this._markerDrag?.marker?.id;

      ctx.beginPath();
      const s0 = this._uvToPixel(uvs[0].u, uvs[0].v, vp);
      ctx.moveTo(s0.x, s0.y);
      for (let i = 1; i < uvs.length; i++) {
        const sp = this._uvToPixel(uvs[i].u, uvs[i].v, vp);
        ctx.lineTo(sp.x, sp.y);
      }
      ctx.closePath();
      ctx.fillStyle = `${marker.color || "#f97316"}${isActive ? "59" : "3d"}`;
      ctx.fill();
      ctx.strokeStyle = isActive ? "#ffffff" : (marker.color || "#f97316");
      ctx.lineWidth = (isActive ? 2.5 : 1.8) * dpr;
      ctx.stroke();

      const oPos = this._uvToPixel(Number(marker.u) ?? 0.5, Number(marker.v) ?? 0.5, vp);
      const tipUV = getMarkerTipUV(marker, plane);
      const tPos = this._uvToPixel(tipUV.u, tipUV.v, vp);

      ctx.save();
      ctx.setLineDash([4 * dpr, 3 * dpr]);
      ctx.strokeStyle = isActive ? "#fef08a" : "rgba(255, 255, 255, 0.55)";
      ctx.lineWidth = 1.3 * dpr;
      ctx.beginPath();
      ctx.moveTo(oPos.x, oPos.y);
      ctx.lineTo(tPos.x, tPos.y);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(oPos.x, oPos.y, (isActive ? 6.5 : 5) * dpr, 0, Math.PI * 2);
      ctx.fillStyle = "#0b1120";
      ctx.fill();
      ctx.lineWidth = 2 * dpr;
      ctx.strokeStyle = isActive ? "#ffffff" : (marker.color || "#f97316");
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(tPos.x, tPos.y, (isActive ? 5.5 : 4) * dpr, 0, Math.PI * 2);
      ctx.fillStyle = isActive ? "#fef08a" : (marker.color || "#f97316");
      ctx.fill();
      ctx.lineWidth = 1.5 * dpr;
      ctx.strokeStyle = "#090d16";
      ctx.stroke();

      if (marker.showLabel !== false || isActive) {
        const lbl = formatMarkerDistanceLabel(marker, gridDist, gridUnits);
        const lx = (oPos.x + tPos.x) * 0.5;
        const ly = (oPos.y + tPos.y) * 0.5 - 8 * dpr;
        ctx.font = `700 ${9.5 * dpr}px system-ui, sans-serif`;
        const lw = ctx.measureText(lbl).width + 10 * dpr;
        ctx.fillStyle = "rgba(9, 13, 22, 0.82)";
        ctx.fillRect(lx - lw * 0.5, ly - 10 * dpr, lw, 14 * dpr);
        ctx.fillStyle = isActive ? "#fef08a" : "#f8fafc";
        ctx.textAlign = "center";
        ctx.fillText(lbl, lx, ly + 0.5 * dpr);
      }
    }

    for (const token of canvas?.tokens?.placeables ?? []) {
      if (!token.visible) continue;
      const uv = plane.canvasToUV(token.x + (token.w || 100) * 0.5, token.y + (token.h || 100) * 0.5);
      if (!uv.valid) continue;

      const dragging = this._draggingTokenId === token.id && this._hoverUV;
      const tp = this._uvToPixel(dragging ? this._hoverUV.u : uv.u, dragging ? this._hoverUV.v : uv.v, vp);
      const r = (token.controlled ? 9 : 7) * dpr;

      ctx.beginPath();
      ctx.arc(tp.x, tp.y, r, 0, Math.PI * 2);
      ctx.fillStyle = token.controlled ? "#38bdf8" : (token.isOwner ? "#4ade80" : "#f43f5e");
      ctx.fill();
      ctx.lineWidth = 2 * dpr;
      ctx.strokeStyle = isTokenProne(token) ? "#fbbf24" : "#090d16";
      ctx.stroke();

      const elev = Number(token.document?.elevation) || 0;
      ctx.fillStyle = "#f8fafc";
      ctx.font = `600 ${9.5 * dpr}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.fillText(elev ? `${token.name} (${elev}ft)` : token.name, tp.x, tp.y - r - 4 * dpr);
    }

    if (this._rulerWaypoints.length >= 2) {
      ctx.beginPath();
      for (let i = 0; i < this._rulerWaypoints.length; i++) {
        const rp = this._uvToPixel(this._rulerWaypoints[i].u, this._rulerWaypoints[i].v, vp);
        if (i === 0) ctx.moveTo(rp.x, rp.y);
        else ctx.lineTo(rp.x, rp.y);
      }
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2.5 * dpr;
      ctx.stroke();

      const last = this._rulerWaypoints[this._rulerWaypoints.length - 1];
      const lbl = this._computeRulerLabel(plane);
      if (lbl) {
        const lp = this._uvToPixel(last.u, last.v, vp);
        const lx = lp.x, ly = lp.y - 12 * dpr;
        ctx.font = `700 ${10.5 * dpr}px system-ui, sans-serif`;
        const w = ctx.measureText(lbl).width + 12 * dpr;
        ctx.fillStyle = "rgba(9, 13, 22, 0.85)";
        ctx.fillRect(lx - w * 0.5, ly - 11 * dpr, w, 16 * dpr);
        ctx.fillStyle = "#7dd3fc";
        ctx.fillText(lbl, lx, ly + dpr);
      }
    }

    ctx.restore();

    ctx.font = `600 ${9 * dpr}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.fillStyle = "#fbbf24";
    ctx.fillText("▲ FAR", vp.x + vp.w * 0.5, vp.y - 7 * dpr);
    ctx.fillStyle = "#38bdf8";
    ctx.fillText("▼ NEAR", vp.x + vp.w * 0.5, vp.y + vp.h + 13 * dpr);

    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.5 * dpr;
    ctx.strokeRect(vp.x, vp.y, vp.w, vp.h);
  }
}
