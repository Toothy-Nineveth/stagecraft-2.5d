// capture-phase dom dragging on #board so foundry's box-select can't steal our handles rahhhh

import { EDITOR_MODES } from "../core/constants.mjs";
import {
  createDefaultOcclusionMask,
  createDefaultPlaneLight,
  getSceneConfig,
  saveSceneConfig
} from "../core/scene-data.mjs";
import { deepCloneSafe } from "../core/foundry-compat.mjs";
import { isQuadConvex } from "../math/homography.mjs";
import { resolveTokenPlane } from "../math/plane-solver.mjs";
import { hexToRgbArray, rgbArrayToInt } from "../rendering/shaders.mjs";

const HIT_RADIUS_SCREEN_PX = 22;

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

export class StageCanvasEditor {
  constructor(controller) {
    this.controller = controller;
    this.stage = null;
    this.layer = null;

    this.mode = EDITOR_MODES.NONE;
    this.selectedPlaneId = null;
    this.selectedMaskId = null;
    this.selectedLightId = null;

    this._draftConfig = null;
    this._dragState = null;
    this._hoveredHandleId = null;
    this._handles = [];
    this._polygonDraft = [];
    this._cursorCanvas = null;

    this._gfx = null;
    this._labelsContainer = null;
    this._boardEl = null;
    this._hudPillEl = null;
    this._lastDrawnZoom = 1;

    this._zoomCheckBound = this._onCanvasPan.bind(this);
    this._onPointerDown = this._handlePointerDown.bind(this);
    this._onPointerMove = this._handlePointerMove.bind(this);
    this._onPointerUp = this._handlePointerUp.bind(this);
    this._onKeyDown = this._handleKeyDown.bind(this);
  }

  attach(editorLayer, stageRenderer) {
    this.detach();
    this.layer = editorLayer;
    this.stage = stageRenderer;

    this._gfx = new PIXI.Graphics();
    this._labelsContainer = new PIXI.Container();
    this._labelsContainer.eventMode = "none";
    this.layer.addChild(this._gfx, this._labelsContainer);

    this._boardEl = (typeof document !== "undefined" ? document.getElementById("board") : null) ?? canvas?.app?.view ?? null;
    if (this._boardEl) {
      // capture: true or foundry eats the click before we ever see it
      this._boardEl.addEventListener("pointerdown", this._onPointerDown, { capture: true });
      globalThis.window?.addEventListener("pointermove", this._onPointerMove, { capture: true });
      globalThis.window?.addEventListener("pointerup", this._onPointerUp, { capture: true });
      globalThis.window?.addEventListener("pointercancel", this._onPointerUp, { capture: true });
    }
    globalThis.window?.addEventListener("keydown", this._onKeyDown);
    globalThis.Hooks?.on("canvasPan", this._zoomCheckBound);

    this.redraw();
  }

  detach() {
    this._removeHudPill();
    if (this._boardEl) {
      this._boardEl.removeEventListener("pointerdown", this._onPointerDown, { capture: true });
      this._boardEl.style.cursor = "";
      this._boardEl = null;
    }
    globalThis.window?.removeEventListener("pointermove", this._onPointerMove, { capture: true });
    globalThis.window?.removeEventListener("pointerup", this._onPointerUp, { capture: true });
    globalThis.window?.removeEventListener("pointercancel", this._onPointerUp, { capture: true });
    globalThis.window?.removeEventListener("keydown", this._onKeyDown);
    globalThis.Hooks?.off("canvasPan", this._zoomCheckBound);

    this._gfx?.destroy(); this._gfx = null;
    this._labelsContainer?.destroy({ children: true }); this._labelsContainer = null;

    this.layer = null;
    this.stage = null;
    this._handles = [];
    this._dragState = null;
    this._draftConfig = null;
    this._hoveredHandleId = null;
    this._polygonDraft = [];
  }

  _onCanvasPan() {
    if (this.mode === EDITOR_MODES.NONE) return;
    if (Math.abs(getCanvasZoom() - this._lastDrawnZoom) > 0.04) this.redraw();
  }

  setMode(mode, targetId = null, { silent = false } = {}) {
    this.mode = mode || EDITOR_MODES.NONE;
    this._dragState = null;
    this._draftConfig = null;
    this._hoveredHandleId = null;
    this._polygonDraft = [];
    if (this._boardEl) this._boardEl.style.cursor = "";

    if (mode === EDITOR_MODES.PLANE && targetId) this.selectedPlaneId = targetId;
    if ((mode === EDITOR_MODES.MASK_EDIT || mode === EDITOR_MODES.MASK_POLYGON) && targetId) {
      this.selectedMaskId = targetId;
    }
    if (mode === EDITOR_MODES.LIGHT && targetId) this.selectedLightId = targetId;

    this._syncHudPill();
    this.redraw();
    if (!silent) this.controller.onEditorModeChanged?.(this.mode);
  }

  _syncHudPill() {
    this._removeHudPill();
    if (this.mode === EDITOR_MODES.NONE || typeof document === "undefined" || !game?.user?.isGM) return;

    const labels = {
      [EDITOR_MODES.PLANE]: "Drag corners or edges to fit floor",
      [EDITOR_MODES.MASK_POLYGON]: "Click outline · Double-click or Enter to finish",
      [EDITOR_MODES.MASK_EDIT]: "Drag vertices & red depth line",
      [EDITOR_MODES.LIGHT]: "Click floor to add light · Drag handles"
    };

    const pill = document.createElement("div");
    pill.className = "stagecraft-edit-hud";
    pill.innerHTML = `
      <i class="fa-solid fa-vector-square" aria-hidden="true"></i>
      <span>${labels[this.mode] || "Editing 2.5D"}</span>
      <button type="button" class="stagecraft-hud-done">Done (Esc)</button>
    `;
    pill.querySelector(".stagecraft-hud-done")?.addEventListener("click", () => this.setMode(EDITOR_MODES.NONE));
    document.body.appendChild(pill);
    this._hudPillEl = pill;
  }

  _removeHudPill() {
    if (this._hudPillEl) {
      this._hudPillEl.remove();
      this._hudPillEl = null;
    }
  }

  _getWorkingConfig() {
    return this._draftConfig ?? this.stage?.config ?? getSceneConfig(canvas?.scene);
  }

  _beginDraft() {
    if (!this._draftConfig) {
      this._draftConfig = deepCloneSafe(this.stage?.config ?? getSceneConfig(canvas?.scene));
    }
    return this._draftConfig;
  }

  async _commitDraft() {
    if (!this._draftConfig) return;
    const toSave = this._draftConfig;
    this._draftConfig = null;
    await saveSceneConfig(toSave, canvas?.scene);
  }

  redraw() {
    if (!this._gfx || !this._labelsContainer) return;

    this._gfx.clear();
    this._labelsContainer.removeChildren().forEach((c) => c.destroy({ children: true }));
    this._handles = [];

    if (this.mode === EDITOR_MODES.NONE || !game?.user?.isGM) return;

    const config = this._getWorkingConfig();
    if (!config) return;

    const zoom = getCanvasZoom();
    this._lastDrawnZoom = zoom;
    const invZ = 1 / zoom;

    if (this.mode === EDITOR_MODES.PLANE) {
      this._drawPlaneEditor(config, invZ);
    } else if (this.mode === EDITOR_MODES.MASK_POLYGON) {
      this._drawPlaneOutlinesSubtle(config, invZ);
      this._drawPolygonTraceDraft(invZ);
    } else if (this.mode === EDITOR_MODES.MASK_EDIT) {
      this._drawPlaneOutlinesSubtle(config, invZ);
      this._drawMaskEditor(config, invZ);
    } else if (this.mode === EDITOR_MODES.LIGHT) {
      this._drawPlaneOutlinesSubtle(config, invZ);
      this._drawLightEditor(config, invZ);
    }
  }

  _drawPlaneOutlinesSubtle(config, invZ) {
    const g = this._gfx;
    for (const p of config.planes ?? []) {
      if (!p.enabled) continue;
      const colorInt = rgbArrayToInt(hexToRgbArray(p.color || "#38bdf8", [0.22, 0.74, 0.97]));
      const [c0, c1, c2, c3] = p.corners;
      g.lineStyle(2 * invZ, colorInt, 0.55);
      g.beginFill(colorInt, 0.05);
      g.moveTo(c0.x, c0.y); g.lineTo(c1.x, c1.y); g.lineTo(c2.x, c2.y); g.lineTo(c3.x, c3.y);
      g.closePath();
      g.endFill();
    }
  }

  _drawPlaneEditor(config, invZ) {
    const g = this._gfx;
    const activeId = this.selectedPlaneId || config.planes?.[0]?.id;
    const shortNames = ["TL", "TR", "BR", "BL"];

    for (const planeData of config.planes ?? []) {
      const isSelected = planeData.id === activeId;
      const corners = planeData.corners;
      const baseColor = isQuadConvex(corners)
        ? rgbArrayToInt(hexToRgbArray(planeData.color || "#38bdf8", [0.22, 0.74, 0.97]))
        : 0xef4444;
      const compiled = this.stage?.planesById?.get(planeData.id);

      g.beginFill(baseColor, isSelected ? 0.14 : 0.05);
      g.lineStyle((isSelected ? 3 : 1.5) * invZ, baseColor, isSelected ? 0.95 : 0.45);
      g.moveTo(corners[0].x, corners[0].y);
      g.lineTo(corners[1].x, corners[1].y);
      g.lineTo(corners[2].x, corners[2].y);
      g.lineTo(corners[3].x, corners[3].y);
      g.closePath();
      g.endFill();

      if (compiled?.valid) {
        const cols = Math.min(20, Math.max(2, Math.round(Number(planeData.worldWidth) || 10)));
        const rows = Math.min(20, Math.max(2, Math.round(Number(planeData.worldHeight) || 12)));
        g.lineStyle(1 * invZ, baseColor, isSelected ? 0.45 : 0.16);

        for (let i = 1; i < cols; i++) {
          const a = compiled.uvToCanvas(i / cols, 0), b = compiled.uvToCanvas(i / cols, 1);
          if (a.valid && b.valid) { g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); }
        }
        for (let j = 1; j < rows; j++) {
          const a = compiled.uvToCanvas(0, j / rows), b = compiled.uvToCanvas(1, j / rows);
          if (a.valid && b.valid) { g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); }
        }

        if (isSelected && compiled.depthVanishingPoint?.finite) {
          const vp = compiled.depthVanishingPoint;
          g.lineStyle(1.5 * invZ, 0xfbbf24, 0.55);
          g.moveTo(corners[0].x, corners[0].y); g.lineTo(vp.x, vp.y);
          g.moveTo(corners[1].x, corners[1].y); g.lineTo(vp.x, vp.y);
          g.lineStyle(1.8 * invZ, 0xf59e0b, 0.5);
          g.moveTo(vp.x - 280 * invZ, vp.y); g.lineTo(vp.x + 280 * invZ, vp.y);
          g.lineStyle(2 * invZ, 0xfef08a, 0.9);
          g.drawCircle(vp.x, vp.y, 7 * invZ);
        }
      }

      if (isSelected) {
        for (let eIdx = 0; eIdx < 4; eIdx++) {
          const a = corners[eIdx], b = corners[(eIdx + 1) % 4];
          this._registerHandle({
            id: `edge:${planeData.id}:${eIdx}`,
            x: (a.x + b.x) * 0.5,
            y: (a.y + b.y) * 0.5,
            radius: 6.5 * invZ,
            shape: "square",
            color: eIdx === 0 ? 0xfbbf24 : 0xe2e8f0,
            cursor: "move",
            invZ,
            onDragStart: (startPos) => {
              this.selectedPlaneId = planeData.id;
              const target = this._beginDraft().planes.find((p) => p.id === planeData.id);
              const idxB = (eIdx + 1) % 4;
              this._dragState = {
                type: "plane-edge",
                plane: target,
                idxA: eIdx,
                idxB,
                startPos,
                origA: { ...target.corners[eIdx] },
                origB: { ...target.corners[idxB] }
              };
            }
          });
        }
      }

      for (let i = 0; i < 4; i++) {
        const c = corners[i];
        const color = i < 2 ? 0xfbbf24 : baseColor;
        this._registerHandle({
          id: `corner:${planeData.id}:${i}`,
          x: c.x,
          y: c.y,
          radius: (isSelected ? 11 : 8) * invZ,
          color,
          cursor: "grab",
          invZ,
          onDragStart: () => {
            this.selectedPlaneId = planeData.id;
            const target = this._beginDraft().planes.find((p) => p.id === planeData.id);
            this._dragState = { type: "plane-corner", plane: target, cornerIdx: i };
          }
        });
        if (isSelected) this._addLabel(shortNames[i], c.x, c.y + (i < 2 ? -20 : 20) * invZ, color, invZ);
      }

      const cx = (corners[0].x + corners[1].x + corners[2].x + corners[3].x) * 0.25;
      const cy = (corners[0].y + corners[1].y + corners[2].y + corners[3].y) * 0.25;
      this._registerHandle({
        id: `center:${planeData.id}`,
        x: cx,
        y: cy,
        radius: (isSelected ? 10 : 7.5) * invZ,
        shape: "diamond",
        color: 0xffffff,
        cursor: "move",
        invZ,
        onDragStart: (startPos) => {
          this.selectedPlaneId = planeData.id;
          const target = this._beginDraft().planes.find((p) => p.id === planeData.id);
          this._dragState = {
            type: "plane-move",
            plane: target,
            startPos,
            origCorners: target.corners.map((pt) => ({ x: pt.x, y: pt.y }))
          };
        }
      });
      this._addLabel(planeData.name, cx, cy - 18 * invZ, 0xffffff, invZ);
      if (isSelected) {
        const farMidX = (corners[0].x + corners[1].x) * 0.5;
        const farMidY = (corners[0].y + corners[1].y) * 0.5;
        const nearMidX = (corners[2].x + corners[3].x) * 0.5;
        const nearMidY = (corners[2].y + corners[3].y) * 0.5;
        this._addLabel("▲ HORIZON (FAR)", farMidX, farMidY - 22 * invZ, 0xfbbf24, invZ);
        this._addLabel("▼ CAMERA (NEAR)", nearMidX, nearMidY + 22 * invZ, 0x38bdf8, invZ);
      }
    }
  }

  _drawPolygonTraceDraft(invZ) {
    const g = this._gfx;
    const pts = this._polygonDraft;
    if (!pts.length) return;

    g.lineStyle(2.5 * invZ, 0x22d3ee, 0.95);
    g.beginFill(0x22d3ee, 0.16);
    g.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
    if (this._cursorCanvas) g.lineTo(this._cursorCanvas.x, this._cursorCanvas.y);
    g.endFill();

    for (let i = 0; i < pts.length; i++) {
      g.lineStyle(2 * invZ, 0x090d16, 1);
      g.beginFill(i === 0 ? 0x4ade80 : 0x22d3ee, 1);
      g.drawCircle(pts[i].x, pts[i].y, (i === 0 ? 8 : 5) * invZ);
      g.endFill();
    }
  }

  _drawMaskEditor(config, invZ) {
    const g = this._gfx;
    for (const mask of config.occlusionMasks ?? []) {
      const isSelected = !this.selectedMaskId || this.selectedMaskId === mask.id;
      const stroke = isSelected ? 0x22d3ee : 0x94a3b8;
      let minX = 0, maxX = 200;

      if (mask.mode === "polygon" && mask.polygon?.length >= 3) {
        minX = Math.min(...mask.polygon.map((p) => p.x));
        maxX = Math.max(...mask.polygon.map((p) => p.x));

        g.lineStyle(2 * invZ, stroke, isSelected ? 0.95 : 0.45);
        g.beginFill(stroke, isSelected ? 0.12 : 0.04);
        g.moveTo(mask.polygon[0].x, mask.polygon[0].y);
        for (let i = 1; i < mask.polygon.length; i++) g.lineTo(mask.polygon[i].x, mask.polygon[i].y);
        g.closePath();
        g.endFill();

        if (isSelected) {
          for (let i = 0; i < mask.polygon.length; i++) {
            const pt = mask.polygon[i];
            this._registerHandle({
              id: `mvert:${mask.id}:${i}`,
              x: pt.x,
              y: pt.y,
              radius: 7.5 * invZ,
              color: 0x22d3ee,
              cursor: "grab",
              invZ,
              onDragStart: () => {
                this.selectedMaskId = mask.id;
                const target = this._beginDraft().occlusionMasks.find((m) => m.id === mask.id);
                this._dragState = { type: "mask-vertex", mask: target, vertexIdx: i };
              }
            });
          }
        }
      } else if (mask.mode === "cutout" && mask.bounds) {
        const b = mask.bounds;
        minX = b.x;
        maxX = b.x + b.width;
        g.lineStyle(2 * invZ, stroke, isSelected ? 0.9 : 0.45);
        g.drawRect(b.x, b.y, b.width, b.height);

        this._registerHandle({
          id: `cmove:${mask.id}`,
          x: b.x + b.width * 0.5,
          y: b.y + b.height * 0.5,
          radius: 10 * invZ,
          shape: "diamond",
          color: 0x38bdf8,
          cursor: "move",
          invZ,
          onDragStart: (startPos) => {
            this.selectedMaskId = mask.id;
            const target = this._beginDraft().occlusionMasks.find((m) => m.id === mask.id);
            this._dragState = {
              type: "cutout-move",
              mask: target,
              offsetX: startPos.x - target.bounds.x,
              offsetY: startPos.y - target.bounds.y
            };
          }
        });

        this._registerHandle({
          id: `cresize:${mask.id}`,
          x: b.x + b.width,
          y: b.y + b.height,
          radius: 9 * invZ,
          shape: "square",
          color: 0xfbbf24,
          cursor: "nwse-resize",
          invZ,
          onDragStart: () => {
            this.selectedMaskId = mask.id;
            const target = this._beginDraft().occlusionMasks.find((m) => m.id === mask.id);
            this._dragState = {
              type: "cutout-resize",
              mask: target,
              aspect: (target.bounds.width || 1) / Math.max(1, target.bounds.height || 1)
            };
          }
        });
      }

      const dy = Number(mask.depthY) || 500;
      const lineLeft = minX - 36 * invZ;
      const lineRight = maxX + 36 * invZ;
      const lineMid = (lineLeft + lineRight) * 0.5;

      g.lineStyle(3 * invZ, 0xf43f5e, 0.95);
      g.moveTo(lineLeft, dy);
      g.lineTo(lineRight, dy);

      this._registerHandle({
        id: `mdepth:${mask.id}`,
        x: lineMid,
        y: dy,
        radius: 10 * invZ,
        color: 0xf43f5e,
        cursor: "ns-resize",
        invZ,
        onDragStart: () => {
          this.selectedMaskId = mask.id;
          const target = this._beginDraft().occlusionMasks.find((m) => m.id === mask.id);
          this._dragState = { type: "mask-depth", mask: target, midX: lineMid };
        }
      });

      this._addLabel(`${mask.name} · Y=${Math.round(dy)}`, lineMid, dy + 18 * invZ, 0xfda4af, invZ);
    }
  }

  _drawLightEditor(config, invZ) {
    const g = this._gfx;
    for (const light of config.planeLights ?? []) {
      const plane = this.stage?.planesById?.get(light.planeId) ?? this.stage?.planes?.[0];
      if (!plane?.valid) continue;

      const lu = Number(light.u) ?? 0.5;
      const lv = Number(light.v) ?? 0.5;
      const floorPt = plane.uvToCanvas(lu, lv);
      if (!floorPt.valid) continue;

      const scale = plane.getScaleAtUV(lu, lv);
      const bulbX = floorPt.x;
      const bulbY = floorPt.y - plane.elevationToLiftPixels(Number(light.height) || 0, scale);
      const colorInt = light.isDarkness
        ? 0x818cf8
        : rgbArrayToInt(hexToRgbArray(light.color || "#ffb454", [1, 0.72, 0.33]));

      const r = Math.max(0.04, Number(light.radius) || 0.34);
      const ratio = (Number(plane.data.worldWidth) || 10) / Math.max(0.5, Number(plane.data.worldHeight) || 12);
      g.lineStyle(2 * invZ, colorInt, 0.65);
      for (let i = 0; i <= 24; i++) {
        const a = (i / 24) * Math.PI * 2;
        const p = plane.uvToCanvas(lu + Math.cos(a) * r, lv + Math.sin(a) * r * ratio);
        if (!p.valid) continue;
        if (i === 0) g.moveTo(p.x, p.y);
        else g.lineTo(p.x, p.y);
      }

      g.lineStyle(2 * invZ, colorInt, 0.85);
      g.moveTo(floorPt.x, floorPt.y);
      g.lineTo(bulbX, bulbY);

      this._registerHandle({
        id: `lmove:${light.id}`,
        x: floorPt.x,
        y: floorPt.y,
        radius: 10 * invZ,
        color: colorInt,
        cursor: "grab",
        invZ,
        onDragStart: () => {
          this.selectedLightId = light.id;
          const target = this._beginDraft().planeLights.find((l) => l.id === light.id);
          this._dragState = { type: "light-move", light: target };
        }
      });

      this._registerHandle({
        id: `lheight:${light.id}`,
        x: bulbX,
        y: bulbY,
        radius: 8 * invZ,
        color: 0xffffff,
        cursor: "ns-resize",
        invZ,
        onDragStart: () => {
          this.selectedLightId = light.id;
          const target = this._beginDraft().planeLights.find((l) => l.id === light.id);
          this._dragState = {
            type: "light-height",
            light: target,
            floorY: floorPt.y,
            pxPerElev: Math.max(2, (Number(plane.data.pixelsPerElevation) || 16) * scale)
          };
        }
      });

      this._addLabel(`${light.name} (${Math.round(light.height || 0)}ft)`, bulbX, bulbY - 18 * invZ, colorInt, invZ);
    }
  }

  _registerHandle({ id, x, y, radius, shape = "circle", color, cursor, invZ, onDragStart }) {
    const g = this._gfx;
    const isHovered = this._hoveredHandleId === id;

    if (isHovered) {
      g.lineStyle(2.5 * invZ, 0xffffff, 0.95);
      g.beginFill(color, 0.28);
      g.drawCircle(x, y, radius * 1.55);
      g.endFill();
    }

    g.lineStyle(2.5 * invZ, 0x090d16, 1);
    g.beginFill(color, isHovered ? 1 : 0.92);

    if (shape === "square") {
      g.drawRect(x - radius, y - radius, radius * 2, radius * 2);
    } else if (shape === "diamond") {
      g.moveTo(x, y - radius * 1.2);
      g.lineTo(x + radius * 1.2, y);
      g.lineTo(x, y + radius * 1.2);
      g.lineTo(x - radius * 1.2, y);
      g.closePath();
    } else {
      g.drawCircle(x, y, radius);
    }
    g.endFill();

    this._handles.push({
      id,
      x,
      y,
      hitRadius: Math.max(radius * 1.4, HIT_RADIUS_SCREEN_PX * invZ),
      cursor,
      onDragStart
    });
  }

  _addLabel(text, x, y, color = 0xffffff, invZ = 1) {
    const label = new PIXI.Text(text, {
      fontFamily: "Signika, system-ui, sans-serif",
      fontSize: Math.round(13 * Math.min(2.2, Math.max(0.75, invZ))),
      fontWeight: "700",
      fill: color,
      stroke: 0x090d16,
      strokeThickness: Math.max(2, Math.round(3 * invZ))
    });
    label.anchor.set(0.5, 0.5);
    label.position.set(x, y);
    this._labelsContainer.addChild(label);
  }

  _findHandleAt(pt) {
    let best = null, bestDist = Infinity;
    for (const h of this._handles) {
      const d = Math.hypot(pt.x - h.x, pt.y - h.y);
      if (d <= h.hitRadius && d < bestDist) { best = h; bestDist = d; }
    }
    return best;
  }

  async _handlePointerDown(event) {
    if (this.mode === EDITOR_MODES.NONE || !game?.user?.isGM || event.button !== 0) return;
    const pos = clientToCanvasCoords(event.clientX, event.clientY);

    const hit = this._findHandleAt(pos);
    if (hit) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this._hoveredHandleId = hit.id;
      hit.onDragStart(pos);
      if (this._boardEl) this._boardEl.style.cursor = "grabbing";
      this._boardEl?.setPointerCapture?.(event.pointerId);
      this.redraw();
      return;
    }

    if (this.mode === EDITOR_MODES.MASK_POLYGON) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (this._polygonDraft.length >= 3) {
        const first = this._polygonDraft[0];
        if (Math.hypot(pos.x - first.x, pos.y - first.y) <= HIT_RADIUS_SCREEN_PX / getCanvasZoom() || event.detail >= 2) {
          await this._finishPolygonMask();
          return;
        }
      }
      this._polygonDraft.push({ x: Math.round(pos.x), y: Math.round(pos.y) });
      this.redraw();
      return;
    }

    if (this.mode === EDITOR_MODES.LIGHT) {
      const match = resolveTokenPlane(pos.x, pos.y, 0, this.stage?.planes ?? []);
      if (!match) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      const draft = deepCloneSafe(this._getWorkingConfig());
      const newLight = createDefaultPlaneLight({
        name: `Light ${(draft.planeLights?.length ?? 0) + 1}`,
        planeId: match.planeId,
        u: Number(match.u.toFixed(4)),
        v: Number(match.v.toFixed(4))
      });
      draft.planeLights.push(newLight);
      this.selectedLightId = newLight.id;
      await saveSceneConfig(draft, canvas?.scene);
    }
  }

  _handlePointerMove(event) {
    if (this.mode === EDITOR_MODES.NONE || !game?.user?.isGM) return;

    const pos = clientToCanvasCoords(event.clientX, event.clientY);
    this._cursorCanvas = pos;

    if (this.mode === EDITOR_MODES.MASK_POLYGON && this._polygonDraft.length > 0) {
      this.redraw();
      return;
    }

    if (this._dragState) {
      event.preventDefault();
      event.stopPropagation();
      const d = this._dragState;

      if (d.type === "plane-corner") {
        d.plane.corners[d.cornerIdx] = { x: Math.round(pos.x), y: Math.round(pos.y) };
      } else if (d.type === "plane-edge") {
        const dx = pos.x - d.startPos.x, dy = pos.y - d.startPos.y;
        d.plane.corners[d.idxA] = { x: Math.round(d.origA.x + dx), y: Math.round(d.origA.y + dy) };
        d.plane.corners[d.idxB] = { x: Math.round(d.origB.x + dx), y: Math.round(d.origB.y + dy) };
      } else if (d.type === "plane-move") {
        const dx = pos.x - d.startPos.x, dy = pos.y - d.startPos.y;
        d.plane.corners = d.origCorners.map((c) => ({ x: Math.round(c.x + dx), y: Math.round(c.y + dy) }));
      } else if (d.type === "mask-vertex") {
        d.mask.polygon[d.vertexIdx] = { x: Math.round(pos.x), y: Math.round(pos.y) };
      } else if (d.type === "mask-depth") {
        d.mask.depthY = Math.round(pos.y);
        const match = resolveTokenPlane(d.midX, pos.y, 0, this.stage?.planes ?? []);
        if (match) { d.mask.depthV = Number(match.v.toFixed(4)); d.mask.planeId = match.planeId; }
      } else if (d.type === "cutout-move") {
        const newX = Math.round(pos.x - d.offsetX), newY = Math.round(pos.y - d.offsetY);
        d.mask.depthY = Math.round((Number(d.mask.depthY) || 500) + (newY - d.mask.bounds.y));
        d.mask.bounds.x = newX;
        d.mask.bounds.y = newY;
        const entry = this.stage?.maskEntries?.get(d.mask.id);
        if (entry?.sprite) entry.sprite.position.set(newX, newY);
      } else if (d.type === "cutout-resize") {
        const newW = Math.max(24, Math.round(pos.x - d.mask.bounds.x));
        const newH = event.shiftKey ? Math.max(24, Math.round(pos.y - d.mask.bounds.y)) : Math.round(newW / d.aspect);
        d.mask.bounds.width = newW;
        d.mask.bounds.height = newH;
        d.mask.depthY = Math.round(d.mask.bounds.y + newH);
        const entry = this.stage?.maskEntries?.get(d.mask.id);
        if (entry?.sprite) { entry.sprite.width = newW; entry.sprite.height = newH; }
      } else if (d.type === "light-move") {
        const match = resolveTokenPlane(pos.x, pos.y, 0, this.stage?.planes ?? []);
        if (!match) return;
        d.light.planeId = match.planeId;
        d.light.u = Number(match.u.toFixed(4));
        d.light.v = Number(match.v.toFixed(4));
      } else if (d.type === "light-height") {
        d.light.height = Math.round(Math.max(0, d.floorY - pos.y) / d.pxPerElev);
      }

      this.stage.applyTransientConfig(this._draftConfig);
      this.redraw();
      return;
    }

    const hovered = this._findHandleAt(pos);
    const nextHoverId = hovered?.id ?? null;
    if (this._boardEl) {
      this._boardEl.style.cursor = hovered
        ? (hovered.cursor || "grab")
        : ((this.mode === EDITOR_MODES.MASK_POLYGON || this.mode === EDITOR_MODES.LIGHT) ? "crosshair" : "");
    }
    if (nextHoverId !== this._hoveredHandleId) {
      this._hoveredHandleId = nextHoverId;
      this.redraw();
    }
  }

  async _handlePointerUp(event) {
    if (!this._dragState) return;
    event.preventDefault();
    event.stopPropagation();
    this._dragState = null;
    if (this._boardEl) {
      this._boardEl.releasePointerCapture?.(event.pointerId);
      this._boardEl.style.cursor = "";
    }
    await this._commitDraft();
  }

  async _handleKeyDown(event) {
    if (this.mode === EDITOR_MODES.NONE) return;
    if (event.key === "Escape") {
      this._polygonDraft = [];
      this._dragState = null;
      this._draftConfig = null;
      this.setMode(EDITOR_MODES.NONE);
    } else if (event.key === "Enter" && this.mode === EDITOR_MODES.MASK_POLYGON && this._polygonDraft.length >= 3) {
      event.preventDefault();
      await this._finishPolygonMask();
    } else if (event.key === "Backspace" && this.mode === EDITOR_MODES.MASK_POLYGON && this._polygonDraft.length > 0) {
      event.preventDefault();
      this._polygonDraft.pop();
      this.redraw();
    }
  }

  async _finishPolygonMask() {
    if (this._polygonDraft.length < 3) return;
    const pts = [...this._polygonDraft];
    this._polygonDraft = [];

    const maxY = Math.max(...pts.map((p) => p.y));
    const avgX = pts.reduce((sum, p) => sum + p.x, 0) / pts.length;
    const match = resolveTokenPlane(avgX, maxY, 0, this.stage?.planes ?? []);

    const draft = deepCloneSafe(this._getWorkingConfig());
    const newMask = createDefaultOcclusionMask({
      name: `Mask ${(draft.occlusionMasks?.length ?? 0) + 1}`,
      mode: "polygon",
      planeId: match?.planeId ?? draft.planes[0]?.id ?? "",
      depthY: Math.round(maxY),
      depthV: match ? Number(match.v.toFixed(4)) : 0.65,
      polygon: pts
    });

    draft.occlusionMasks.push(newMask);
    this.selectedMaskId = newMask.id;
    await saveSceneConfig(draft, canvas?.scene);
    this.setMode(EDITOR_MODES.MASK_EDIT, newMask.id);
  }
}
