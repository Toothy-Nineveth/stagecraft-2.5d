// top-down orthographic minimap — unwarps plane for easy token dragging, rulers & area shapes

import {
  createDefaultTacticalMarker,
  getSceneConfig,
  getTacticalMarkers,
  saveTacticalMarkers
} from "../core/scene-data.mjs";
import { getApplicationV2, getHandlebarsApplicationMixin, isTokenProne } from "../core/foundry-compat.mjs";
import { compilePlanes, generateTacticalShapeUVs } from "../math/plane-solver.mjs";

const ApplicationV2 = getApplicationV2();
const HandlebarsApplicationMixin = getHandlebarsApplicationMixin();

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
    position: { width: 360, height: 440 },
    actions: {
      setTool: StagecraftMinimapApp._onSetTool,
      setShape: StagecraftMinimapApp._onSetShape,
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
    this._rulerWaypoints = [];
    this._markerDraft = null;
    this._hoverUV = null;
    this._renderAbort = null;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const planes = getSceneConfig(canvas?.scene).planes ?? [];
    if (!this.activePlaneId || !planes.some((p) => p.id === this.activePlaneId)) {
      this.activePlaneId = planes[0]?.id ?? null;
    }

    return {
      ...context,
      planes: planes.map((p) => ({ id: p.id, name: p.name, selected: p.id === this.activePlaneId })),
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

    // abort stale listeners so appv2 re-renders don't stack duplicate handlers
    this._renderAbort?.abort();
    this._renderAbort = new AbortController();
    const { signal } = this._renderAbort;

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
      this._canvasEl.addEventListener("contextmenu", (e) => this._onContextMenu(e), { signal });
    }

    this._startLoop();
  }

  async _onClose(options) {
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

  _getViewportRect(plane) {
    const c = this._canvasEl;
    if (!c || !plane) return { x: 20, y: 20, w: 300, h: 300, worldW: 10, worldH: 12 };
    const pad = 24;
    const worldW = Math.max(1, Number(plane.data.worldWidth) || 10);
    const worldH = Math.max(1, Number(plane.data.worldHeight) || 12);
    const scale = Math.min(Math.max(40, c.width - pad * 2) / worldW, Math.max(40, c.height - pad * 2) / worldH);
    const w = worldW * scale, h = worldH * scale;
    return { x: (c.width - w) * 0.5, y: (c.height - h) * 0.5, w, h, worldW, worldH };
  }

  _eventToUV(event, plane) {
    const rect = this._canvasEl.getBoundingClientRect();
    const px = (event.clientX - rect.left) * (this._canvasEl.width / Math.max(1, rect.width));
    const py = (event.clientY - rect.top) * (this._canvasEl.height / Math.max(1, rect.height));
    const vp = this._getViewportRect(plane);
    let u = (px - vp.x) / vp.w;
    let v = (py - vp.y) / vp.h;

    if (this.snapToGrid && this.tool !== "move") {
      u = Math.round(u * vp.worldW * 2) / (vp.worldW * 2);
      v = Math.round(v * vp.worldH * 2) / (vp.worldH * 2);
    }

    return { u: Math.min(1.15, Math.max(-0.15, u)), v: Math.min(1.15, Math.max(-0.15, v)) };
  }

  _findTokenAtUV(u, v, plane) {
    const vp = this._getViewportRect(plane);
    const px = vp.x + u * vp.w, py = vp.y + v * vp.h;
    let best = null, bestDist = 18;

    for (const token of canvas?.tokens?.placeables ?? []) {
      if (!token.visible) continue;
      const uv = plane.canvasToUV(token.x + (token.w || 100) * 0.5, token.y + (token.h || 100) * 0.5);
      if (!uv.valid) continue;
      const d = Math.hypot(vp.x + uv.u * vp.w - px, vp.y + uv.v * vp.h - py);
      if (d < bestDist) { bestDist = d; best = token; }
    }
    return best;
  }

  _onPointerDown(event) {
    if (event.button !== 0) return;
    const plane = this._getActiveCompiledPlane();
    if (!plane) return;

    this._canvasEl.setPointerCapture?.(event.pointerId);
    const pt = this._eventToUV(event, plane);

    if (this.tool === "move") {
      const tok = this._findTokenAtUV(pt.u, pt.v, plane);
      if (tok?.isOwner) {
        tok.control({ releaseOthers: !event.shiftKey });
        this._draggingTokenId = tok.id;
      }
      return;
    }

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
    const pt = this._eventToUV(event, plane);
    this._hoverUV = pt;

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
      const dxSq = (pt.u - this._markerDraft.u) * (Number(plane.data.worldWidth) || 10);
      const dySq = (pt.v - this._markerDraft.v) * (Number(plane.data.worldHeight) || 12);
      this._markerDraft.radiusSquares = Math.max(0.5, Number(Math.hypot(dxSq, dySq).toFixed(2)));
      this._markerDraft.angleDeg = Math.round((Math.atan2(dySq, dxSq) * 180) / Math.PI);
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapPreviewMarker(this._markerDraft);
    }
  }

  async _onPointerUp(event) {
    const plane = this._getActiveCompiledPlane();
    if (!plane) return;
    const pt = this._eventToUV(event, plane);

    if (this.tool === "move" && this._draggingTokenId) {
      const token = canvas?.tokens?.get(this._draggingTokenId);
      this._draggingTokenId = null;
      this.controller.stageRenderer.tacticalProjector?.setLiveMinimapDragTarget(null);
      if (token?.isOwner) {
        const target = plane.uvToCanvas(pt.u, pt.v);
        if (target.valid) {
          const update = { x: Math.round(target.x - (token.w || 100) * 0.5), y: Math.round(target.y - (token.h || 100) * 0.5) };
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

    if (this.tool === "marker") {
      const pt = this._eventToUV(event, plane);
      const markers = getTacticalMarkers(canvas?.scene);
      let bestIdx = -1, bestDist = 0.22;
      for (let i = 0; i < markers.length; i++) {
        const m = markers[i];
        if (m.planeId && m.planeId !== plane.id) continue;
        const d = Math.hypot((m.u ?? 0.5) - pt.u, (m.v ?? 0.5) - pt.v);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      if (bestIdx >= 0) {
        markers.splice(bestIdx, 1);
        await saveTacticalMarkers(markers, canvas?.scene);
        this.controller.stageRenderer.tacticalProjector?.refresh();
        this.render();
      }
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
    const th = Math.max(180, Math.round(rect.height * dpr));
    if (c.width !== tw || c.height !== th) { c.width = tw; c.height = th; }

    ctx.fillStyle = "#0b1120";
    ctx.fillRect(0, 0, c.width, c.height);

    const plane = this._getActiveCompiledPlane();
    if (!plane) return;

    const vp = this._getViewportRect(plane);
    ctx.fillStyle = "#162033";
    ctx.fillRect(vp.x, vp.y, vp.w, vp.h);

    const cols = Math.max(1, Math.round(vp.worldW));
    const rows = Math.max(1, Math.round(vp.worldH));
    ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
    ctx.lineWidth = dpr;
    ctx.beginPath();
    for (let i = 0; i <= cols; i++) {
      const x = vp.x + (i / cols) * vp.w;
      ctx.moveTo(x, vp.y); ctx.lineTo(x, vp.y + vp.h);
    }
    for (let j = 0; j <= rows; j++) {
      const y = vp.y + (j / rows) * vp.h;
      ctx.moveTo(vp.x, y); ctx.lineTo(vp.x + vp.w, y);
    }
    ctx.stroke();

    ctx.font = `600 ${9 * dpr}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.fillStyle = "#fbbf24";
    ctx.fillText("▲ FAR", vp.x + vp.w * 0.5, vp.y - 7 * dpr);
    ctx.fillStyle = "#38bdf8";
    ctx.fillText("▼ NEAR", vp.x + vp.w * 0.5, vp.y + vp.h + 13 * dpr);

    const config = getSceneConfig(canvas?.scene);
    ctx.save();
    ctx.setLineDash([5 * dpr, 4 * dpr]);
    for (const m of config.occlusionMasks ?? []) {
      if (!m.enabled || (m.planeId && m.planeId !== plane.id)) continue;
      const my = vp.y + (Number(m.depthV) || 0.5) * vp.h;
      ctx.strokeStyle = "rgba(244, 63, 94, 0.78)";
      ctx.lineWidth = 1.5 * dpr;
      ctx.beginPath(); ctx.moveTo(vp.x, my); ctx.lineTo(vp.x + vp.w, my); ctx.stroke();
    }
    ctx.restore();

    for (const light of config.planeLights ?? []) {
      if (!light.enabled || (light.planeId && light.planeId !== plane.id)) continue;
      ctx.beginPath();
      ctx.arc(vp.x + (Number(light.u) ?? 0.5) * vp.w, vp.y + (Number(light.v) ?? 0.5) * vp.h, Math.max(6, (Number(light.radius) || 0.34) * vp.w), 0, Math.PI * 2);
      ctx.fillStyle = light.isDarkness ? "rgba(30, 27, 75, 0.38)" : "rgba(251, 191, 36, 0.14)";
      ctx.fill();
      ctx.strokeStyle = light.isDarkness ? "#818cf8" : (light.color || "#ffb454");
      ctx.lineWidth = dpr;
      ctx.stroke();
    }

    const markers = [...getTacticalMarkers(canvas?.scene)];
    if (this._markerDraft) markers.push(this._markerDraft);
    for (const marker of markers) {
      if (marker.planeId && marker.planeId !== plane.id) continue;
      const uvs = generateTacticalShapeUVs(marker, plane);
      if (uvs.length < 3) continue;
      ctx.beginPath();
      ctx.moveTo(vp.x + uvs[0].u * vp.w, vp.y + uvs[0].v * vp.h);
      for (let i = 1; i < uvs.length; i++) ctx.lineTo(vp.x + uvs[i].u * vp.w, vp.y + uvs[i].v * vp.h);
      ctx.closePath();
      ctx.fillStyle = `${marker.color || "#f97316"}44`;
      ctx.fill();
      ctx.strokeStyle = marker.color || "#f97316";
      ctx.lineWidth = 2 * dpr;
      ctx.stroke();
    }

    for (const token of canvas?.tokens?.placeables ?? []) {
      if (!token.visible) continue;
      const uv = plane.canvasToUV(token.x + (token.w || 100) * 0.5, token.y + (token.h || 100) * 0.5);
      if (!uv.valid) continue;

      const dragging = this._draggingTokenId === token.id && this._hoverUV;
      const tx = vp.x + (dragging ? this._hoverUV.u : uv.u) * vp.w;
      const ty = vp.y + (dragging ? this._hoverUV.v : uv.v) * vp.h;
      const r = (token.controlled ? 9 : 7) * dpr;

      ctx.beginPath();
      ctx.arc(tx, ty, r, 0, Math.PI * 2);
      ctx.fillStyle = token.controlled ? "#38bdf8" : (token.isOwner ? "#4ade80" : "#f43f5e");
      ctx.fill();
      ctx.lineWidth = 2 * dpr;
      ctx.strokeStyle = isTokenProne(token) ? "#fbbf24" : "#090d16";
      ctx.stroke();

      const elev = Number(token.document?.elevation) || 0;
      ctx.fillStyle = "#f8fafc";
      ctx.font = `600 ${9.5 * dpr}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.fillText(elev ? `${token.name} (${elev}ft)` : token.name, tx, ty - r - 4 * dpr);
    }

    if (this._rulerWaypoints.length >= 2) {
      ctx.beginPath();
      for (let i = 0; i < this._rulerWaypoints.length; i++) {
        const rx = vp.x + this._rulerWaypoints[i].u * vp.w;
        const ry = vp.y + this._rulerWaypoints[i].v * vp.h;
        if (i === 0) ctx.moveTo(rx, ry);
        else ctx.lineTo(rx, ry);
      }
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2.5 * dpr;
      ctx.stroke();

      const last = this._rulerWaypoints[this._rulerWaypoints.length - 1];
      const lbl = this._computeRulerLabel(plane);
      if (lbl) {
        const lx = vp.x + last.u * vp.w, ly = vp.y + last.v * vp.h - 12 * dpr;
        ctx.font = `700 ${10.5 * dpr}px system-ui, sans-serif`;
        const w = ctx.measureText(lbl).width + 12 * dpr;
        ctx.fillStyle = "rgba(9, 13, 22, 0.85)";
        ctx.fillRect(lx - w * 0.5, ly - 11 * dpr, w, 16 * dpr);
        ctx.fillStyle = "#7dd3fc";
        ctx.fillText(lbl, lx, ly + dpr);
      }
    }

    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.5 * dpr;
    ctx.strokeRect(vp.x, vp.y, vp.w, vp.h);
  }
}
