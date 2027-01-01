// projects floor grids, rulers, minimap shapes & foundry templates onto the perspective plane

import { getTacticalMarkers } from "../core/scene-data.mjs";
import { getSceneRect } from "../core/foundry-compat.mjs";
import { clipInfiniteLineToConvexPolygon } from "../math/homography.mjs";
import { generateTacticalShapeUVs, resolveTokenPlane } from "../math/plane-solver.mjs";
import { formatMarkerDistanceLabel, getMarkerTipUV } from "../tools/marker-controller.mjs";
import { hexToRgbArray, rgbArrayToInt } from "./shaders.mjs";

export function buildInfiniteGridSegments(plane, sceneRect, maxLinesPerAxis = 64) {
  if (!plane?.valid) return [];
  const cols = Math.max(1, Math.round(Number(plane.data.worldWidth) || 8));
  const rows = Math.max(1, Math.round(Number(plane.data.worldHeight) || 8));
  const segments = [];

  if (!plane.unbounded) {
    const cLim = Math.min(maxLinesPerAxis, cols);
    const rLim = Math.min(maxLinesPerAxis, rows);
    for (let i = 0; i <= cLim; i++) {
      const a = plane.uvToCanvas(i / cLim, 0);
      const b = plane.uvToCanvas(i / cLim, 1);
      if (a.valid && b.valid) segments.push([a, b]);
    }
    for (let j = 0; j <= rLim; j++) {
      const a = plane.uvToCanvas(0, j / rLim);
      const b = plane.uvToCanvas(1, j / rLim);
      if (a.valid && b.valid) segments.push([a, b]);
    }
    return segments;
  }

  const r = sceneRect ?? getSceneRect();
  const poly = plane.getVisibleGroundPolygon(r, plane.horizonMarginPx);
  if (poly.length < 3) return [];

  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const pt of poly) {
    const uv = plane.canvasToUV(pt.x, pt.y);
    if (!uv.valid) continue;
    if (uv.u < uMin) uMin = uv.u;
    if (uv.u > uMax) uMax = uv.u;
    if (uv.v < vMin) vMin = uv.v;
    if (uv.v > vMax) vMax = uv.v;
  }
  if (!Number.isFinite(uMin) || !Number.isFinite(vMin)) return [];

  let iuStart = Math.floor(uMin * cols);
  let iuEnd = Math.ceil(uMax * cols);
  let ivStart = Math.floor(vMin * rows);
  let ivEnd = Math.ceil(vMax * rows);

  const uSpan = iuEnd - iuStart;
  const vSpan = ivEnd - ivStart;
  const uStep = uSpan > maxLinesPerAxis ? Math.ceil(uSpan / maxLinesPerAxis) : 1;
  const vStep = vSpan > maxLinesPerAxis ? Math.ceil(vSpan / maxLinesPerAxis) : 1;

  iuStart = Math.floor(iuStart / uStep) * uStep;
  ivStart = Math.floor(ivStart / vStep) * vStep;

  const vProbeA = Math.min(vMax, 1.0);
  const vProbeB = Math.max(vMin + 0.05, vProbeA - 0.5);
  for (let iu = iuStart; iu <= iuEnd; iu += uStep) {
    const u = iu / cols;
    const p1 = plane.uvToCanvas(u, vProbeA);
    const p2 = plane.uvToCanvas(u, vProbeB);
    if (!p1.valid || !p2.valid) continue;
    const clipped = clipInfiniteLineToConvexPolygon(p1, p2, poly);
    if (clipped) segments.push(clipped);
  }

  for (let iv = ivStart; iv <= ivEnd; iv += vStep) {
    const v = iv / rows;
    const p1 = plane.uvToCanvas(0, v);
    const p2 = plane.uvToCanvas(1, v);
    if (!p1.valid || !p2.valid) continue;
    if (plane.vanishingLine.finite) {
      const midX = (p1.x + p2.x) * 0.5;
      const midY = (p1.y + p2.y) * 0.5;
      if (plane.signedDistanceToHorizon(midX, midY) < plane.horizonMarginPx - 1) continue;
    }
    const clipped = clipInfiniteLineToConvexPolygon(p1, p2, poly);
    if (clipped) segments.push(clipped);
  }

  return segments;
}

export class TacticalProjector {
  constructor() {
    this.layer = null;
    this.stage = null;
    this.markerController = null;
    this._gridGfx = null;
    this._markersGfx = null;
    this._rulerGfx = null;
    this._markerLabelsContainer = null;
    this._labelsContainer = null;
    this._liveMinimapRuler = null;
    this._liveMinimapPreviewMarker = null;
    this._liveMinimapDragTarget = null;
    this._lastNativeRulerSig = "";
  }

  attach(tacticalLayer, stageRenderer) {
    this.detach();
    this.layer = tacticalLayer;
    this.stage = stageRenderer;

    this._gridGfx = new PIXI.Graphics();
    this._markersGfx = new PIXI.Graphics();
    this._rulerGfx = new PIXI.Graphics();
    this._markerLabelsContainer = new PIXI.Container();
    this._markerLabelsContainer.eventMode = "none";
    this._labelsContainer = new PIXI.Container();
    this._labelsContainer.eventMode = "none";

    this.layer.addChild(
      this._gridGfx,
      this._markersGfx,
      this._rulerGfx,
      this._markerLabelsContainer,
      this._labelsContainer
    );
    this.refresh();
  }

  detach() {
    this._restoreNativeTemplateAlpha();
    this._gridGfx?.destroy(); this._gridGfx = null;
    this._markersGfx?.destroy(); this._markersGfx = null;
    this._rulerGfx?.destroy(); this._rulerGfx = null;
    this._markerLabelsContainer?.destroy({ children: true }); this._markerLabelsContainer = null;
    this._labelsContainer?.destroy({ children: true }); this._labelsContainer = null;
    this.layer = null;
    this.stage = null;
    this._lastNativeRulerSig = "";
  }

  setLiveMinimapRuler(data) {
    this._liveMinimapRuler = data;
    this._drawRulers();
  }

  setLiveMinimapPreviewMarker(data) {
    this._liveMinimapPreviewMarker = data;
    this._drawMarkers();
  }

  setLiveMinimapDragTarget(data) {
    this._liveMinimapDragTarget = data;
    this._drawRulers();
  }

  refresh() {
    if (!this.layer || !this.stage) return;
    this._drawPerspectiveGrid();
    this._drawMarkers();
    this._drawRulers();
  }

  tick() {
    if (!this.layer || !this.stage?.config?.enabled) return;
    if (!this.stage.config.tacticalOverlay?.projectRulerOnPlane) return;

    // dirty-check waypoints so we don't spawn PIXI.Text every single frame
    const waypoints = canvas?.controls?.ruler?.waypoints ?? canvas?.controls?.ruler?.path ?? [];
    let sig = "";
    for (let i = 0; i < waypoints.length; i++) sig += `${Math.round(waypoints[i].x)},${Math.round(waypoints[i].y)};`;
    if (sig !== this._lastNativeRulerSig) {
      this._lastNativeRulerSig = sig;
      this._drawRulers();
    }
  }

  _drawPerspectiveGrid() {
    if (!this._gridGfx) return;
    this._gridGfx.clear();
    const overlay = this.stage?.config?.tacticalOverlay;
    if (!overlay?.showGridOnPlane) return;

    const colorInt = rgbArrayToInt(hexToRgbArray(overlay.gridColor || "#ffffff", [1, 1, 1]));
    const alpha = Math.min(1, Math.max(0.02, Number(overlay.gridOpacity) ?? 0.24));

    const sceneRect = getSceneRect();
    for (const plane of this.stage.planes) {
      const segs = buildInfiniteGridSegments(plane, sceneRect, 72);
      this._gridGfx.lineStyle(1.5, colorInt, alpha);
      for (const [a, b] of segs) {
        this._gridGfx.moveTo(a.x, a.y);
        this._gridGfx.lineTo(b.x, b.y);
      }
    }
  }

  _drawMarkers() {
    if (!this._markersGfx) return;
    this._markersGfx.clear();
    this._markerLabelsContainer?.removeChildren().forEach((c) => c.destroy({ children: true }));

    const baseMarkers = this.markerController?.getMarkersForRender?.() ?? getTacticalMarkers(canvas?.scene);
    const markers = [...baseMarkers];
    if (this._liveMinimapPreviewMarker) {
      const prevIdx = markers.findIndex((m) => m.id && m.id === this._liveMinimapPreviewMarker.id);
      if (prevIdx >= 0) markers[prevIdx] = this._liveMinimapPreviewMarker;
      else markers.push(this._liveMinimapPreviewMarker);
    }

    const hoveredId = this.markerController?.hoveredMarkerId ?? null;
    const selectedId = this.markerController?.selectedMarkerId ?? null;
    const invZ = 1 / Math.max(0.25, Number(canvas?.stage?.scale?.x) || 1);
    const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
    const gridUnits = canvas?.scene?.grid?.units || "ft";

    for (const marker of markers) {
      const plane = this.stage.planesById.get(marker.planeId) ?? this.stage.planes[0];
      if (!plane?.valid) continue;
      const isActive = marker.id === hoveredId
        || marker.id === selectedId
        || marker === this._liveMinimapPreviewMarker;
      this._renderProjectedShape(this._markersGfx, marker, plane, {
        interactive: true,
        isActive,
        invZ,
        gridDist,
        gridUnits
      });
    }

    const projectTpls = Boolean(this.stage?.config?.enabled && this.stage?.config?.tacticalOverlay?.projectTemplatesOnPlane);
    if (!canvas?.templates?.placeables) return;

    const shapeMap = { circle: "circle", cone: "cone", rect: "rect", ray: "ray" };

    for (const tpl of canvas.templates.placeables) {
      if (!projectTpls) {
        if (tpl.template) tpl.template.alpha = 1.0;
        continue;
      }
      const doc = tpl.document;
      const match = doc ? resolveTokenPlane(doc.x, doc.y, 0, this.stage.planes) : null;
      if (!match?.plane?.valid) {
        if (tpl.template) tpl.template.alpha = 1.0;
        continue;
      }

      // dim flat template so it doesn't double-render over the projected one
      if (tpl.template) tpl.template.alpha = 0.14;
      this._renderProjectedShape(this._markersGfx, {
        shape: shapeMap[doc.t] ?? "circle",
        u: match.u,
        v: match.v,
        radiusSquares: Math.max(0.5, (Number(doc.distance) || gridDist) / gridDist),
        widthSquares: Math.max(0.5, (Number(doc.width) || gridDist) / gridDist),
        angleDeg: Number(doc.direction) || 0,
        coneAngleDeg: Number(doc.angle) || 53.13,
        color: doc.fillColor || "#f97316",
        fillAlpha: 0.28,
        lineAlpha: 0.9,
        showLabel: true
      }, match.plane, {
        interactive: false,
        isActive: Boolean(tpl.hover),
        invZ,
        gridDist,
        gridUnits
      });
    }
  }

  _restoreNativeTemplateAlpha() {
    for (const tpl of canvas?.templates?.placeables ?? []) {
      if (tpl.template) tpl.template.alpha = 1.0;
    }
  }

  _renderProjectedShape(gfx, marker, plane, opts = {}) {
    const uvPts = generateTacticalShapeUVs(marker, plane);
    if (uvPts.length < 3) return;

    const screenPts = [];
    for (const pt of uvPts) {
      const p = plane.uvToCanvas(pt.u, pt.v);
      if (p.valid) screenPts.push(p);
    }
    if (screenPts.length < 3) return;

    const {
      interactive = false,
      isActive = false,
      invZ = 1,
      gridDist = 5,
      gridUnits = "ft"
    } = opts;

    const colorInt = rgbArrayToInt(hexToRgbArray(marker.color || "#f97316", [0.98, 0.45, 0.09]));
    const strokeAlpha = isActive ? 1.0 : (Number(marker.lineAlpha) ?? 0.9);
    const fillAlpha = Math.min(0.85, (Number(marker.fillAlpha) ?? 0.28) + (isActive ? 0.1 : 0));

    gfx.lineStyle((isActive ? 3.2 : 2.5) * Math.min(1.6, invZ), isActive ? 0xffffff : colorInt, strokeAlpha);
    gfx.beginFill(colorInt, fillAlpha);
    gfx.moveTo(screenPts[0].x, screenPts[0].y);
    for (let i = 1; i < screenPts.length; i++) gfx.lineTo(screenPts[i].x, screenPts[i].y);
    gfx.closePath();
    gfx.endFill();

    if (isActive) {
      gfx.lineStyle(2 * Math.min(1.6, invZ), colorInt, 0.95);
      gfx.moveTo(screenPts[0].x, screenPts[0].y);
      for (let i = 1; i < screenPts.length; i++) gfx.lineTo(screenPts[i].x, screenPts[i].y);
      gfx.closePath();
    }

    const center = plane.uvToCanvas(marker.u, marker.v);
    const tipUV = getMarkerTipUV(marker, plane);
    const tip = plane.uvToCanvas(tipUV.u, tipUV.v);

    if (center.valid && tip.valid) {
      gfx.lineStyle(2 * Math.min(1.4, invZ), 0x090d16, isActive ? 0.8 : 0.45);
      gfx.moveTo(center.x, center.y);
      gfx.lineTo(tip.x, tip.y);
      gfx.lineStyle(1.4 * Math.min(1.4, invZ), 0xffffff, isActive ? 0.95 : 0.55);
      gfx.moveTo(center.x, center.y);
      gfx.lineTo(tip.x, tip.y);
    }

    if (interactive && center.valid) {
      const r = (isActive ? 10 : 7.5) * Math.min(1.8, invZ);
      gfx.lineStyle(2.5 * Math.min(1.5, invZ), isActive ? 0xffffff : colorInt, 0.98);
      gfx.beginFill(0x0b1120, 0.9);
      gfx.drawCircle(center.x, center.y, r);
      gfx.endFill();

      gfx.lineStyle(1.6 * Math.min(1.4, invZ), colorInt, 0.95);
      gfx.moveTo(center.x - r * 0.45, center.y);
      gfx.lineTo(center.x + r * 0.45, center.y);
      gfx.moveTo(center.x, center.y - r * 0.45);
      gfx.lineTo(center.x, center.y + r * 0.45);

      if (tip.valid) {
        const tr = (isActive ? 7.5 : 5) * Math.min(1.8, invZ);
        gfx.lineStyle(2 * Math.min(1.5, invZ), 0x090d16, 0.95);
        gfx.beginFill(isActive ? 0xfef08a : colorInt, isActive ? 1.0 : 0.85);
        gfx.drawCircle(tip.x, tip.y, tr);
        gfx.endFill();
      }
    } else if (center.valid) {
      gfx.lineStyle(2, 0xffffff, 0.85);
      gfx.drawCircle(center.x, center.y, 4);
    }

    if (this._markerLabelsContainer && (marker.showLabel !== false || isActive) && (tip.valid || center.valid)) {
      const anchor = (center.valid && tip.valid)
        ? { x: (center.x + tip.x) * 0.5, y: (center.y + tip.y) * 0.5 }
        : (tip.valid ? tip : center);
      const labelText = formatMarkerDistanceLabel(marker, gridDist, gridUnits);
      const text = new PIXI.Text(labelText, {
        fontFamily: "Signika, system-ui, sans-serif",
        fontSize: Math.round((isActive ? 14 : 12.5) * Math.min(1.8, Math.max(0.85, invZ))),
        fontWeight: "700",
        fill: isActive ? 0xfef08a : 0xffffff,
        stroke: 0x090d16,
        strokeThickness: Math.max(3, Math.round(3.5 * invZ))
      });
      text.anchor.set(0.5, 1);
      text.position.set(anchor.x, anchor.y - 8 * Math.min(1.6, invZ));
      this._markerLabelsContainer.addChild(text);
    }
  }

  _drawRulers() {
    if (!this._rulerGfx || !this._labelsContainer) return;
    this._rulerGfx.clear();
    this._labelsContainer.removeChildren().forEach((c) => c.destroy({ children: true }));

    if (this._liveMinimapDragTarget) {
      const plane = this.stage.planesById.get(this._liveMinimapDragTarget.planeId) ?? this.stage.planes[0];
      if (plane?.valid) {
        this._renderProjectedShape(this._rulerGfx, {
          shape: "circle",
          u: this._liveMinimapDragTarget.u,
          v: this._liveMinimapDragTarget.v,
          radiusSquares: 0.45,
          color: "#38bdf8",
          fillAlpha: 0.25,
          lineAlpha: 0.95,
          showLabel: false
        }, plane);
      }
    }

    if (this._liveMinimapRuler?.waypoints?.length >= 2) {
      const plane = this.stage.planesById.get(this._liveMinimapRuler.planeId) ?? this.stage.planes[0];
      if (plane?.valid) {
        this._drawProjectedUVPolyline(plane, this._liveMinimapRuler.waypoints, 0x38bdf8, this._liveMinimapRuler.label);
      }
    }

    if (this.stage?.config?.tacticalOverlay?.projectRulerOnPlane) {
      const raw = canvas?.controls?.ruler?.waypoints ?? [];
      if (raw.length >= 2) {
        const match = resolveTokenPlane(raw[0].x, raw[0].y, 0, this.stage.planes);
        if (match?.plane?.valid) {
          const uvWps = raw.map((w) => {
            const uv = match.plane.canvasToUV(w.x, w.y);
            return { u: uv.u, v: uv.v };
          });
          let totalSq = 0;
          for (let i = 1; i < uvWps.length; i++) {
            totalSq += match.plane.distanceInSquares(uvWps[i - 1].u, uvWps[i - 1].v, uvWps[i].u, uvWps[i].v);
          }
          const gridDist = Number(canvas?.scene?.grid?.distance) || 5;
          const units = canvas?.scene?.grid?.units || "ft";
          this._drawProjectedUVPolyline(match.plane, uvWps, 0xfbbf24, `${Math.round(totalSq * gridDist)} ${units}`);
        }
      }
    }
  }

  _drawProjectedUVPolyline(plane, uvWaypoints, colorInt, labelText) {
    const g = this._rulerGfx;
    g.lineStyle(4, 0x090d16, 0.7);
    this._traceSubdividedPath(g, plane, uvWaypoints);
    g.lineStyle(2.5, colorInt, 0.96);
    this._traceSubdividedPath(g, plane, uvWaypoints);

    let lastScreen = null;
    for (const wp of uvWaypoints) {
      const p = plane.uvToCanvas(wp.u, wp.v);
      if (!p.valid) continue;
      lastScreen = p;
      g.lineStyle(2, 0x090d16, 0.95);
      g.beginFill(colorInt, 1);
      g.drawCircle(p.x, p.y, 5.5);
      g.endFill();
    }

    if (lastScreen && labelText) {
      const text = new PIXI.Text(labelText, {
        fontFamily: "Signika, system-ui, sans-serif",
        fontSize: 14,
        fontWeight: "700",
        fill: 0xffffff,
        stroke: 0x090d16,
        strokeThickness: 4
      });
      text.anchor.set(0.5, 1);
      text.position.set(lastScreen.x, lastScreen.y - 12);
      this._labelsContainer.addChild(text);
    }
  }

  _traceSubdividedPath(gfx, plane, uvWaypoints) {
    let started = false;
    for (let i = 1; i < uvWaypoints.length; i++) {
      const a = uvWaypoints[i - 1], b = uvWaypoints[i];
      for (let s = 0; s <= 10; s++) {
        const t = s / 10;
        const pt = plane.uvToCanvas(a.u + (b.u - a.u) * t, a.v + (b.v - a.v) * t);
        if (!pt.valid) continue;
        if (!started) { gfx.moveTo(pt.x, pt.y); started = true; }
        else gfx.lineTo(pt.x, pt.y);
      }
    }
  }
}
