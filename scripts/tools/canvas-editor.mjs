// capture-phase dom dragging on #board so foundry's box-select can't steal our handles rahhhh

import { EDITOR_MODES } from "../core/constants.mjs";
import {
  createDefaultOcclusionMask,
  createDefaultPlaneLight,
  getSceneConfig,
  saveSceneConfig
} from "../core/scene-data.mjs";
import { deepCloneSafe, getSceneRect } from "../core/foundry-compat.mjs";
import { isQuadConvex } from "../math/homography.mjs";
import { resolveTokenPlane } from "../math/plane-solver.mjs";
import { hexToRgbArray, rgbArrayToInt } from "../rendering/shaders.mjs";
import { buildInfiniteGridSegments } from "../rendering/tactical-projector.mjs";
import { computeCalibratedGridFromSpan, formatDistanceSpan } from "../ui/studio-app.mjs";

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
    this._pickCorners = [];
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
    this._pickCorners = [];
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
    this._pickCorners = [];
    if (this._boardEl) this._boardEl.style.cursor = "";

    if ((mode === EDITOR_MODES.PLANE || mode === EDITOR_MODES.PLANE_PICK || mode === EDITOR_MODES.WALKABLE_TRACE) && targetId) {
      this.selectedPlaneId = targetId;
    }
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
      [EDITOR_MODES.PLANE]: "Calibrate quad · Drag VP or Roll · Shift = symmetric",
      [EDITOR_MODES.PLANE_PICK]: "Click 4 calibration corners: Far-Left → Far-Right → Near-Right → Near-Left",
      [EDITOR_MODES.WALKABLE_TRACE]: "Click playable boundary · Double-click or Enter to close",
      [EDITOR_MODES.MASK_POLYGON]: "Click outline · Double-click or Enter to finish",
      [EDITOR_MODES.MASK_EDIT]: "Drag vertices & red depth line",
      [EDITOR_MODES.LIGHT]: "Click floor to add light · Drag handles"
    };

    const pill = document.createElement("div");
    pill.className = "stagecraft-edit-hud";

    let spanHtml = "";
    if (this.mode === EDITOR_MODES.PLANE) {
      const cfg = this._getWorkingConfig();
      const activeId = this.selectedPlaneId || cfg?.planes?.[0]?.id;
      const planeData = cfg?.planes?.find((p) => p.id === activeId) ?? cfg?.planes?.[0];
      const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
      const units = canvas?.scene?.grid?.units || "ft";
      const curSpan = Math.round((Number(planeData?.worldWidth) || 8) * gridDist * 10) / 10;
      const maxSpan = Math.max(gridDist * 40, Math.ceil(curSpan * 1.5));
      const stepSpan = Math.max(1, Number((gridDist * 0.5).toFixed(1)));
      const formatted = formatDistanceSpan(planeData?.worldWidth || 8, gridDist, units);
      spanHtml = `
        <span class="stagecraft-hud-sep" aria-hidden="true"></span>
        <label class="stagecraft-hud-scale" title="Slide to set how many ${units} the floor calibration bar spans">
          <span>Scale</span>
          <input type="range" class="stagecraft-hud-range" min="${gridDist}" max="${maxSpan}" step="${stepSpan}" value="${curSpan}" aria-label="Calibration width in ${units}" aria-valuetext="${formatted}">
          <output class="stagecraft-hud-val">${formatted}</output>
        </label>
      `;
    }

    pill.innerHTML = `
      <i class="fa-solid fa-vector-square" aria-hidden="true"></i>
      <span>${labels[this.mode] || "Editing 2.5D"}</span>
      ${spanHtml}
      <button type="button" class="stagecraft-hud-done">Done (Esc)</button>
    `;
    pill.querySelector(".stagecraft-hud-done")?.addEventListener("click", () => this.setMode(EDITOR_MODES.NONE));

    const rangeEl = pill.querySelector(".stagecraft-hud-range");
    const outEl = pill.querySelector(".stagecraft-hud-val");
    if (rangeEl) {
      const syncVisual = () => {
        rangeEl.style.setProperty("--attr-min", rangeEl.min || "5");
        rangeEl.style.setProperty("--attr-max", rangeEl.max || "200");
        rangeEl.style.setProperty("--control-value", rangeEl.value);
        const units = canvas?.scene?.grid?.units || "ft";
        const n = Math.round(Number(rangeEl.value) * 10) / 10;
        const txt = `${Number.isInteger(n) ? n : n.toFixed(1)} ${units}`;
        rangeEl.setAttribute("aria-valuetext", txt);
        if (outEl) outEl.textContent = txt;
      };
      syncVisual();

      rangeEl.addEventListener("input", () => {
        syncVisual();
        const draft = this._beginDraft();
        const activeId = this.selectedPlaneId || draft.planes?.[0]?.id;
        const target = draft.planes.find((p) => p.id === activeId) ?? draft.planes[0];
        if (!target) return;
        const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
        const sized = computeCalibratedGridFromSpan(Number(rangeEl.value), gridDist, target.worldWidth, target.worldHeight);
        target.worldWidth = sized.worldWidth;
        target.worldHeight = sized.worldHeight;
        this.stage?.applyTransientConfig(draft);
        this.redraw();
      });

      rangeEl.addEventListener("change", async () => {
        await this._commitDraft();
        if (this.controller.studioApp?.rendered) this.controller.studioApp.render();
      });
    }

    document.body.appendChild(pill);
    this._hudPillEl = pill;
  }

  syncHudSpanSlider() {
    if (!this._hudPillEl || this.mode !== EDITOR_MODES.PLANE) return;
    const rangeEl = this._hudPillEl.querySelector(".stagecraft-hud-range");
    const outEl = this._hudPillEl.querySelector(".stagecraft-hud-val");
    if (!rangeEl || document.activeElement === rangeEl) return;
    const cfg = this._getWorkingConfig();
    const activeId = this.selectedPlaneId || cfg?.planes?.[0]?.id;
    const planeData = cfg?.planes?.find((p) => p.id === activeId) ?? cfg?.planes?.[0];
    if (!planeData) return;
    const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
    const units = canvas?.scene?.grid?.units || "ft";
    const curSpan = Math.round((Number(planeData.worldWidth) || 8) * gridDist * 10) / 10;
    if (curSpan > Number(rangeEl.max)) rangeEl.max = String(Math.ceil(curSpan * 1.5));
    rangeEl.value = String(curSpan);
    rangeEl.style.setProperty("--attr-max", rangeEl.max);
    rangeEl.style.setProperty("--control-value", rangeEl.value);
    const txt = formatDistanceSpan(planeData.worldWidth, gridDist, units);
    rangeEl.setAttribute("aria-valuetext", txt);
    if (outEl) outEl.textContent = txt;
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
    } else if (this.mode === EDITOR_MODES.PLANE_PICK) {
      this._drawPlaneOutlinesSubtle(config, invZ);
      this._drawPlanePickDraft(invZ);
    } else if (this.mode === EDITOR_MODES.WALKABLE_TRACE) {
      this._drawPlaneOutlinesSubtle(config, invZ);
      this._drawWalkableTraceDraft(config, invZ);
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
    const sceneRect = getSceneRect();

    for (const planeData of config.planes ?? []) {
      const isSelected = planeData.id === activeId;
      const corners = planeData.corners;
      const baseColor = isQuadConvex(corners)
        ? rgbArrayToInt(hexToRgbArray(planeData.color || "#38bdf8", [0.22, 0.74, 0.97]))
        : 0xef4444;
      const compiled = this.stage?.planesById?.get(planeData.id);

      if (compiled?.valid) {
        const segs = buildInfiniteGridSegments(compiled, sceneRect, isSelected ? 52 : 24);
        g.lineStyle(1 * invZ, baseColor, isSelected ? 0.34 : 0.14);
        for (const [a, b] of segs) {
          g.moveTo(a.x, a.y);
          g.lineTo(b.x, b.y);
        }
      }

      if (Array.isArray(planeData.walkablePolygon) && planeData.walkablePolygon.length >= 3) {
        const wp = planeData.walkablePolygon;
        g.lineStyle(2.2 * invZ, 0x4ade80, isSelected ? 0.9 : 0.4);
        g.beginFill(0x4ade80, isSelected ? 0.07 : 0.02);
        g.moveTo(wp[0].x, wp[0].y);
        for (let i = 1; i < wp.length; i++) g.lineTo(wp[i].x, wp[i].y);
        g.closePath();
        g.endFill();
      }

      g.beginFill(baseColor, isSelected ? 0.14 : 0.05);
      g.lineStyle((isSelected ? 3 : 1.5) * invZ, baseColor, isSelected ? 0.95 : 0.45);
      g.moveTo(corners[0].x, corners[0].y);
      g.lineTo(corners[1].x, corners[1].y);
      g.lineTo(corners[2].x, corners[2].y);
      g.lineTo(corners[3].x, corners[3].y);
      g.closePath();
      g.endFill();

      const cx = (corners[0].x + corners[1].x + corners[2].x + corners[3].x) * 0.25;
      const cy = (corners[0].y + corners[1].y + corners[2].y + corners[3].y) * 0.25;

      if (isSelected && compiled?.valid) {
        const vl = compiled.vanishingLine;
        if (vl.finite) {
          const hSeg = compiled.getHorizonLineSegment(sceneRect, 0);
          if (hSeg) {
            g.lineStyle(2.4 * invZ, 0xf59e0b, 0.85);
            g.moveTo(hSeg[0].x, hSeg[0].y);
            g.lineTo(hSeg[1].x, hSeg[1].y);

            const hMidX = (hSeg[0].x + hSeg[1].x) * 0.5;
            const hMidY = (hSeg[0].y + hSeg[1].y) * 0.5;
            const rollSign = vl.rollDeg >= 0 ? "+" : "";
            this._addLabel(`HORIZON (${rollSign}${vl.rollDeg.toFixed(1)}°)`, hMidX, hMidY - 18 * invZ, 0xfbbf24, invZ);

            const rollHandleX = hMidX + vl.tx * Math.min(220 * invZ, sceneRect.width * 0.18);
            const rollHandleY = hMidY + vl.ty * Math.min(220 * invZ, sceneRect.width * 0.18);
            this._registerHandle({
              id: `roll:${planeData.id}`,
              x: rollHandleX,
              y: rollHandleY,
              radius: 8 * invZ,
              shape: "circle",
              color: 0xf59e0b,
              cursor: "grab",
              invZ,
              onDragStart: (startPos) => {
                this.selectedPlaneId = planeData.id;
                const target = this._beginDraft().planes.find((p) => p.id === planeData.id);
                const oc = target.corners.map((pt) => ({ x: pt.x, y: pt.y }));
                const pivotX = (oc[0].x + oc[1].x + oc[2].x + oc[3].x) * 0.25;
                const pivotY = (oc[0].y + oc[1].y + oc[2].y + oc[3].y) * 0.25;
                this._dragState = {
                  type: "plane-roll",
                  plane: target,
                  pivot: { x: pivotX, y: pivotY },
                  startAngle: Math.atan2(startPos.y - pivotY, startPos.x - pivotX),
                  origCorners: oc
                };
              }
            });
            this._addLabel("ROLL", rollHandleX, rollHandleY - 16 * invZ, 0xf59e0b, invZ);
          }

          const clipSeg = compiled.getHorizonLineSegment(sceneRect, compiled.horizonMarginPx);
          if (clipSeg) {
            g.lineStyle(1.4 * invZ, 0x38bdf8, 0.55);
            const dx = clipSeg[1].x - clipSeg[0].x;
            const dy = clipSeg[1].y - clipSeg[0].y;
            const len = Math.max(1, Math.hypot(dx, dy));
            const dash = 14 * invZ;
            for (let d = 0; d < len; d += dash * 2) {
              const t0 = d / len;
              const t1 = Math.min(1, (d + dash) / len);
              g.moveTo(clipSeg[0].x + dx * t0, clipSeg[0].y + dy * t0);
              g.lineTo(clipSeg[0].x + dx * t1, clipSeg[0].y + dy * t1);
            }
          }
        }

        if (compiled.depthVanishingPoint?.finite) {
          const vp = compiled.depthVanishingPoint;
          g.lineStyle(1.5 * invZ, 0xfbbf24, 0.55);
          g.moveTo(corners[0].x, corners[0].y); g.lineTo(vp.x, vp.y);
          g.moveTo(corners[1].x, corners[1].y); g.lineTo(vp.x, vp.y);

          if (Math.hypot(vp.x - cx, vp.y - cy) < 2800) {
            this._registerHandle({
              id: `vp:${planeData.id}`,
              x: vp.x,
              y: vp.y,
              radius: 9 * invZ,
              shape: "diamond",
              color: 0xfef08a,
              cursor: "crosshair",
              invZ,
              onDragStart: () => {
                this.selectedPlaneId = planeData.id;
                const target = this._beginDraft().planes.find((p) => p.id === planeData.id);
                const c = target.corners;
                const blToVp = Math.max(10, Math.hypot(vp.x - c[3].x, vp.y - c[3].y));
                const brToVp = Math.max(10, Math.hypot(vp.x - c[2].x, vp.y - c[2].y));
                const tL = Math.min(0.92, Math.max(0.12, Math.hypot(c[0].x - c[3].x, c[0].y - c[3].y) / blToVp));
                const tR = Math.min(0.92, Math.max(0.12, Math.hypot(c[1].x - c[2].x, c[1].y - c[2].y) / brToVp));
                this._dragState = {
                  type: "plane-vp",
                  plane: target,
                  bl: { ...c[3] },
                  br: { ...c[2] },
                  tL,
                  tR
                };
              }
            });
            this._addLabel("VP", vp.x, vp.y - 18 * invZ, 0xfef08a, invZ);
          } else {
            g.lineStyle(2 * invZ, 0xfef08a, 0.9);
            g.drawCircle(vp.x, vp.y, 7 * invZ);
          }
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

      const rollAxis = compiled?.getHorizonDirection?.() ?? { tx: 1, ty: 0 };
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
            const pairIdx = i === 0 ? 1 : (i === 1 ? 0 : (i === 2 ? 3 : 2));
            const midX = (target.corners[i].x + target.corners[pairIdx].x) * 0.5;
            const midY = (target.corners[i].y + target.corners[pairIdx].y) * 0.5;
            this._dragState = {
              type: "plane-corner",
              plane: target,
              cornerIdx: i,
              pairIdx,
              mirrorMid: { x: midX, y: midY },
              rollAxis
            };
          }
        });
        if (isSelected) this._addLabel(shortNames[i], c.x, c.y + (i < 2 ? -20 : 20) * invZ, color, invZ);
      }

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
      this._addLabel(`${planeData.name} (CAL)`, cx, cy - 18 * invZ, 0xffffff, invZ);

      if (isSelected) {
        const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
        const gridUnits = canvas?.scene?.grid?.units || "ft";
        const widthLabel = formatDistanceSpan(planeData.worldWidth || 8, gridDist, gridUnits);
        const depthLabel = formatDistanceSpan(planeData.worldHeight || 6, gridDist, gridUnits);
        this._drawDimensionBar(corners[3], corners[2], widthLabel, 34 * invZ, 0x38bdf8, invZ, { x: cx, y: cy });
        this._drawDimensionBar(corners[3], corners[0], depthLabel, 34 * invZ, 0xfbbf24, invZ, { x: cx, y: cy });
      }
    }
  }

  _drawDimensionBar(pA, pB, labelText, offsetPx, colorInt, invZ, inwardRef) {
    const g = this._gfx;
    const dx = pB.x - pA.x;
    const dy = pB.y - pA.y;
    const len = Math.hypot(dx, dy);
    if (len < 12) return;

    const ux = dx / len;
    const uy = dy / len;
    let nx = -uy;
    let ny = ux;
    const midX = (pA.x + pB.x) * 0.5;
    const midY = (pA.y + pB.y) * 0.5;
    if (inwardRef && (inwardRef.x - midX) * nx + (inwardRef.y - midY) * ny > 0) {
      nx = -nx;
      ny = -ny;
    }

    const a2x = pA.x + nx * offsetPx;
    const a2y = pA.y + ny * offsetPx;
    const b2x = pB.x + nx * offsetPx;
    const b2y = pB.y + ny * offsetPx;
    const tick = 7 * invZ;
    const arrow = Math.min(10 * invZ, len * 0.18);

    g.lineStyle(1.4 * invZ, colorInt, 0.45);
    g.moveTo(pA.x + nx * 6 * invZ, pA.y + ny * 6 * invZ);
    g.lineTo(a2x + nx * tick, a2y + ny * tick);
    g.moveTo(pB.x + nx * 6 * invZ, pB.y + ny * 6 * invZ);
    g.lineTo(b2x + nx * tick, b2y + ny * tick);

    g.lineStyle(4 * invZ, 0x090d16, 0.78);
    g.moveTo(a2x, a2y);
    g.lineTo(b2x, b2y);

    g.lineStyle(2.4 * invZ, colorInt, 0.98);
    g.moveTo(a2x, a2y);
    g.lineTo(b2x, b2y);

    g.moveTo(a2x + ux * arrow + nx * tick * 0.7, a2y + uy * arrow + ny * tick * 0.7);
    g.lineTo(a2x, a2y);
    g.lineTo(a2x + ux * arrow - nx * tick * 0.7, a2y + uy * arrow - ny * tick * 0.7);

    g.moveTo(b2x - ux * arrow + nx * tick * 0.7, b2y - uy * arrow + ny * tick * 0.7);
    g.lineTo(b2x, b2y);
    g.lineTo(b2x - ux * arrow - nx * tick * 0.7, b2y - uy * arrow - ny * tick * 0.7);

    const lblX = (a2x + b2x) * 0.5 + nx * 16 * invZ;
    const lblY = (a2y + b2y) * 0.5 + ny * 16 * invZ;
    this._addLabel(labelText, lblX, lblY, colorInt, invZ);
  }

  _drawWalkableTraceDraft(config, invZ) {
    const g = this._gfx;
    const activeId = this.selectedPlaneId || config.planes?.[0]?.id;
    const planeData = config.planes?.find((p) => p.id === activeId);
    const compiled = this.stage?.planesById?.get(activeId);
    if (compiled?.valid) {
      const hSeg = compiled.getHorizonLineSegment(getSceneRect(), compiled.horizonMarginPx);
      if (hSeg) {
        g.lineStyle(2 * invZ, 0xfbbf24, 0.7);
        g.moveTo(hSeg[0].x, hSeg[0].y);
        g.lineTo(hSeg[1].x, hSeg[1].y);
      }
    }

    if (planeData?.walkablePolygon?.length >= 3 && !this._polygonDraft.length) {
      const wp = planeData.walkablePolygon;
      g.lineStyle(2.5 * invZ, 0x4ade80, 0.85);
      g.beginFill(0x4ade80, 0.12);
      g.moveTo(wp[0].x, wp[0].y);
      for (let i = 1; i < wp.length; i++) g.lineTo(wp[i].x, wp[i].y);
      g.closePath();
      g.endFill();
    }

    const pts = this._polygonDraft;
    if (!pts.length) return;
    g.lineStyle(2.5 * invZ, 0x4ade80, 0.95);
    g.beginFill(0x4ade80, 0.16);
    g.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
    if (this._cursorCanvas) g.lineTo(this._cursorCanvas.x, this._cursorCanvas.y);
    g.endFill();

    for (let i = 0; i < pts.length; i++) {
      g.lineStyle(2 * invZ, 0x090d16, 1);
      g.beginFill(i === 0 ? 0xfbbf24 : 0x4ade80, 1);
      g.drawCircle(pts[i].x, pts[i].y, (i === 0 ? 8 : 5) * invZ);
      g.endFill();
    }
  }

  _drawPlanePickDraft(invZ) {
    const g = this._gfx;
    const pts = this._pickCorners;
    const labels = ["1 TL", "2 TR", "3 BR", "4 BL"];

    if (pts.length > 0) {
      g.lineStyle(2.5 * invZ, 0x38bdf8, 0.95);
      g.beginFill(0x38bdf8, 0.14);
      g.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
      if (this._cursorCanvas && pts.length < 4) g.lineTo(this._cursorCanvas.x, this._cursorCanvas.y);
      if (pts.length >= 2) g.closePath();
      g.endFill();
    }

    for (let i = 0; i < pts.length; i++) {
      const color = i < 2 ? 0xfbbf24 : 0x38bdf8;
      g.lineStyle(2.5 * invZ, 0x090d16, 1);
      g.beginFill(color, 1);
      g.drawCircle(pts[i].x, pts[i].y, 9 * invZ);
      g.endFill();
      this._addLabel(labels[i], pts[i].x, pts[i].y - 18 * invZ, color, invZ);
    }

    if (this._cursorCanvas && pts.length < 4) {
      const nextColor = pts.length < 2 ? 0xfbbf24 : 0x38bdf8;
      g.lineStyle(2 * invZ, nextColor, 0.85);
      g.drawCircle(this._cursorCanvas.x, this._cursorCanvas.y, 7 * invZ);
      this._addLabel(labels[pts.length], this._cursorCanvas.x, this._cursorCanvas.y - 18 * invZ, nextColor, invZ);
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
      const lineMid = Number.isFinite(Number(mask.depthX)) && mask.depthX !== null && mask.depthX !== ""
        ? Number(mask.depthX)
        : (minX + maxX) * 0.5;
      const halfSpan = Math.max(80 * invZ, (maxX - minX) * 0.5 + 36 * invZ);
      const primary = this.stage?.planes?.[0];
      const hDir = primary?.getHorizonDirection?.() ?? { tx: 1, ty: 0 };

      g.lineStyle(3 * invZ, 0xf43f5e, 0.95);
      g.moveTo(lineMid - hDir.tx * halfSpan, dy - hDir.ty * halfSpan);
      g.lineTo(lineMid + hDir.tx * halfSpan, dy + hDir.ty * halfSpan);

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

    if (this.mode === EDITOR_MODES.PLANE_PICK) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this._pickCorners.push({ x: Math.round(pos.x), y: Math.round(pos.y) });
      if (this._pickCorners.length >= 4) {
        await this._finishPlanePick();
      } else {
        this.redraw();
      }
      return;
    }

    if (this.mode === EDITOR_MODES.MASK_POLYGON || this.mode === EDITOR_MODES.WALKABLE_TRACE) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (this._polygonDraft.length >= 3) {
        const first = this._polygonDraft[0];
        if (Math.hypot(pos.x - first.x, pos.y - first.y) <= HIT_RADIUS_SCREEN_PX / getCanvasZoom() || event.detail >= 2) {
          if (this.mode === EDITOR_MODES.WALKABLE_TRACE) await this._finishWalkablePolygon();
          else await this._finishPolygonMask();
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

    if (this.mode === EDITOR_MODES.PLANE_PICK) {
      if (this._boardEl) this._boardEl.style.cursor = "crosshair";
      this.redraw();
      return;
    }

    if ((this.mode === EDITOR_MODES.MASK_POLYGON || this.mode === EDITOR_MODES.WALKABLE_TRACE) && this._polygonDraft.length > 0) {
      this.redraw();
      return;
    }

    if (this._dragState) {
      event.preventDefault();
      event.stopPropagation();
      const d = this._dragState;

      if (d.type === "plane-corner") {
        const nx = Math.round(pos.x);
        const ny = Math.round(pos.y);
        d.plane.corners[d.cornerIdx] = { x: nx, y: ny };
        if (event.shiftKey && d.pairIdx !== undefined && d.mirrorMid) {
          const ax = d.rollAxis?.tx ?? 1;
          const ay = d.rollAxis?.ty ?? 0;
          const vx = nx - d.mirrorMid.x;
          const vy = ny - d.mirrorMid.y;
          const proj = vx * ax + vy * ay;
          d.plane.corners[d.pairIdx] = {
            x: Math.round(nx - 2 * proj * ax),
            y: Math.round(ny - 2 * proj * ay)
          };
        }
      } else if (d.type === "plane-roll") {
        const ang = Math.atan2(pos.y - d.pivot.y, pos.x - d.pivot.x) - d.startAngle;
        const cos = Math.cos(ang);
        const sin = Math.sin(ang);
        d.plane.corners = d.origCorners.map((c) => {
          const dx = c.x - d.pivot.x;
          const dy = c.y - d.pivot.y;
          return {
            x: Math.round(d.pivot.x + dx * cos - dy * sin),
            y: Math.round(d.pivot.y + dx * sin + dy * cos)
          };
        });
      } else if (d.type === "plane-vp") {
        const candTL = {
          x: Math.round(d.bl.x + (pos.x - d.bl.x) * d.tL),
          y: Math.round(d.bl.y + (pos.y - d.bl.y) * d.tL)
        };
        const candTR = {
          x: Math.round(d.br.x + (pos.x - d.br.x) * d.tR),
          y: Math.round(d.br.y + (pos.y - d.br.y) * d.tR)
        };
        const nextCorners = [candTL, candTR, d.br, d.bl];
        if (isQuadConvex(nextCorners)) {
          d.plane.corners[0] = candTL;
          d.plane.corners[1] = candTR;
        }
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
        d.mask.depthX = Math.round(d.midX);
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
        : ((this.mode === EDITOR_MODES.MASK_POLYGON || this.mode === EDITOR_MODES.WALKABLE_TRACE || this.mode === EDITOR_MODES.LIGHT) ? "crosshair" : "");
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
      this._pickCorners = [];
      this._dragState = null;
      this._draftConfig = null;
      this.setMode(EDITOR_MODES.NONE);
    } else if (event.key === "Enter" && this.mode === EDITOR_MODES.WALKABLE_TRACE && this._polygonDraft.length >= 3) {
      event.preventDefault();
      await this._finishWalkablePolygon();
    } else if (event.key === "Enter" && this.mode === EDITOR_MODES.MASK_POLYGON && this._polygonDraft.length >= 3) {
      event.preventDefault();
      await this._finishPolygonMask();
    } else if (event.key === "Backspace" && this.mode === EDITOR_MODES.PLANE_PICK && this._pickCorners.length > 0) {
      event.preventDefault();
      this._pickCorners.pop();
      this.redraw();
    } else if (event.key === "Backspace" && (this.mode === EDITOR_MODES.MASK_POLYGON || this.mode === EDITOR_MODES.WALKABLE_TRACE) && this._polygonDraft.length > 0) {
      event.preventDefault();
      this._polygonDraft.pop();
      this.redraw();
    }
  }

  async _finishPlanePick() {
    let pts = this._pickCorners.slice(0, 4);
    this._pickCorners = [];
    if (pts.length < 4) return;

    if (!isQuadConvex(pts)) {
      const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
      const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
      pts = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
      const topTwo = pts.map((p, idx) => ({ p, idx })).sort((a, b) => a.p.y - b.p.y).slice(0, 2);
      const tlIdx = topTwo[0].p.x <= topTwo[1].p.x ? topTwo[0].idx : topTwo[1].idx;
      pts = [pts[tlIdx], pts[(tlIdx + 1) % 4], pts[(tlIdx + 2) % 4], pts[(tlIdx + 3) % 4]];
    }

    const draft = deepCloneSafe(this._getWorkingConfig());
    const target = draft.planes.find((p) => p.id === this.selectedPlaneId) ?? draft.planes[0];
    if (!target) return;
    target.corners = pts;
    this.selectedPlaneId = target.id;
    await saveSceneConfig(draft, canvas?.scene);
    this.setMode(EDITOR_MODES.PLANE, target.id);
  }

  async _finishWalkablePolygon() {
    if (this._polygonDraft.length < 3) return;
    const pts = [...this._polygonDraft];
    this._polygonDraft = [];

    const draft = deepCloneSafe(this._getWorkingConfig());
    const target = draft.planes.find((p) => p.id === this.selectedPlaneId) ?? draft.planes[0];
    if (!target) return;
    target.walkablePolygon = pts;
    await saveSceneConfig(draft, canvas?.scene);
    this.setMode(EDITOR_MODES.PLANE, target.id);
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
