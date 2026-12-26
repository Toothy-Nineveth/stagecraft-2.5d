// projects floor grids, rulers, minimap shapes & foundry templates onto the perspective plane

import { getTacticalMarkers } from "../core/scene-data.mjs";
import { generateTacticalShapeUVs, resolveTokenPlane } from "../math/plane-solver.mjs";
import { hexToRgbArray, rgbArrayToInt } from "./shaders.mjs";

export class TacticalProjector {
  constructor() {
    this.layer = null;
    this.stage = null;
    this._gridGfx = null;
    this._markersGfx = null;
    this._rulerGfx = null;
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
    this._labelsContainer = new PIXI.Container();
    this._labelsContainer.eventMode = "none";

    this.layer.addChild(this._gridGfx, this._markersGfx, this._rulerGfx, this._labelsContainer);
    this.refresh();
  }

  detach() {
    this._restoreNativeTemplateAlpha();
    this._gridGfx?.destroy(); this._gridGfx = null;
    this._markersGfx?.destroy(); this._markersGfx = null;
    this._rulerGfx?.destroy(); this._rulerGfx = null;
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

    for (const plane of this.stage.planes) {
      const cols = Math.min(40, Math.max(1, Math.round(Number(plane.data.worldWidth) || 10)));
      const rows = Math.min(40, Math.max(1, Math.round(Number(plane.data.worldHeight) || 12)));
      this._gridGfx.lineStyle(1.5, colorInt, alpha);

      for (let i = 0; i <= cols; i++) {
        const a = plane.uvToCanvas(i / cols, 0), b = plane.uvToCanvas(i / cols, 1);
        if (a.valid && b.valid) { this._gridGfx.moveTo(a.x, a.y); this._gridGfx.lineTo(b.x, b.y); }
      }
      for (let j = 0; j <= rows; j++) {
        const a = plane.uvToCanvas(0, j / rows), b = plane.uvToCanvas(1, j / rows);
        if (a.valid && b.valid) { this._gridGfx.moveTo(a.x, a.y); this._gridGfx.lineTo(b.x, b.y); }
      }
    }
  }

  _drawMarkers() {
    if (!this._markersGfx) return;
    this._markersGfx.clear();

    const markers = [...getTacticalMarkers(canvas?.scene)];
    if (this._liveMinimapPreviewMarker) markers.push(this._liveMinimapPreviewMarker);

    for (const marker of markers) {
      const plane = this.stage.planesById.get(marker.planeId) ?? this.stage.planes[0];
      if (plane?.valid) this._renderProjectedShape(this._markersGfx, marker, plane);
    }

    const projectTpls = Boolean(this.stage?.config?.enabled && this.stage?.config?.tacticalOverlay?.projectTemplatesOnPlane);
    if (!canvas?.templates?.placeables) return;

    const gridDist = Math.max(1, Number(canvas?.scene?.grid?.distance) || 5);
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
        lineAlpha: 0.9
      }, match.plane);
    }
  }

  _restoreNativeTemplateAlpha() {
    for (const tpl of canvas?.templates?.placeables ?? []) {
      if (tpl.template) tpl.template.alpha = 1.0;
    }
  }

  _renderProjectedShape(gfx, marker, plane) {
    const uvPts = generateTacticalShapeUVs(marker, plane);
    if (uvPts.length < 3) return;

    const screenPts = [];
    for (const pt of uvPts) {
      const p = plane.uvToCanvas(pt.u, pt.v);
      if (p.valid) screenPts.push(p);
    }
    if (screenPts.length < 3) return;

    const colorInt = rgbArrayToInt(hexToRgbArray(marker.color || "#f97316", [0.98, 0.45, 0.09]));
    gfx.lineStyle(2.5, colorInt, Number(marker.lineAlpha) ?? 0.9);
    gfx.beginFill(colorInt, Number(marker.fillAlpha) ?? 0.28);
    gfx.moveTo(screenPts[0].x, screenPts[0].y);
    for (let i = 1; i < screenPts.length; i++) gfx.lineTo(screenPts[i].x, screenPts[i].y);
    gfx.closePath();
    gfx.endFill();

    const center = plane.uvToCanvas(marker.u, marker.v);
    if (center.valid) {
      gfx.lineStyle(2, 0xffffff, 0.85);
      gfx.drawCircle(center.x, center.y, 4);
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
          lineAlpha: 0.95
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
