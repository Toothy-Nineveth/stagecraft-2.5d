// gm inspector drawer (appv2) — live 60fps preview while dragging sliders, debounced save

import { EDITOR_MODES, MODULE_ID, REFLECTION_TYPES } from "../core/constants.mjs";
import {
  computeMapRatioGridSize,
  createDefaultPlane,
  createDefaultPlaneLight,
  getSceneConfig,
  saveSceneConfig
} from "../core/scene-data.mjs";
import { isQuadConvex } from "../math/homography.mjs";
import {
  deepCloneSafe,
  getApplicationV2,
  getFilePickerClass,
  getHandlebarsApplicationMixin,
  getSceneRect
} from "../core/foundry-compat.mjs";
import { resolveTokenPlane } from "../math/plane-solver.mjs";
import { computePerspectiveStep } from "../tools/plane-navigation.mjs";

const ApplicationV2 = getApplicationV2();
const HandlebarsApplicationMixin = getHandlebarsApplicationMixin();

function setNestedProp(obj, path, value) {
  const parts = path.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

export function computeCalibratedGridFromSpan(spanDistance, gridDistance = 5, curWorldW = 8, curWorldH = 6) {
  const gDist = Math.max(0.5, Number(gridDistance) || 5);
  const targetSpan = Math.max(gDist, Number(spanDistance) || gDist * 8);
  const nextW = Math.max(1, Math.min(80, Number((targetSpan / gDist).toFixed(2))));
  const aspect = Math.max(0.15, Math.min(6, (Number(curWorldH) || 6) / Math.max(0.5, Number(curWorldW) || 8)));
  const nextH = Math.max(1, Math.min(80, Number((nextW * aspect).toFixed(2))));
  return { worldWidth: nextW, worldHeight: nextH };
}

export function formatDistanceSpan(squares, gridDistance = 5, units = "ft") {
  const val = Math.round(Math.max(0.25, Number(squares) || 1) * Math.max(0.5, Number(gridDistance) || 5) * 10) / 10;
  const numStr = Number.isInteger(val) ? String(val) : val.toFixed(1);
  return `${numStr} ${units || "ft"}`;
}

export function buildPlanePresetCorners(preset, rect) {
  const r = rect ?? { x: 0, y: 0, width: 1600, height: 900 };
  const presets = {
    street:  [[0.42, 0.56], [0.58, 0.56], [0.76, 0.90], [0.24, 0.90]],
    horizon: [[0.34, 0.52], [0.66, 0.52], [0.80, 0.90], [0.20, 0.90]],
    room:    [[0.30, 0.44], [0.70, 0.44], [0.84, 0.88], [0.16, 0.88]],
    iso:     [[0.26, 0.34], [0.74, 0.34], [0.82, 0.86], [0.18, 0.86]]
  };
  const coords = presets[preset] ?? presets.street;
  return coords.map(([fx, fy]) => ({
    x: Math.round(r.x + r.width * fx),
    y: Math.round(r.y + r.height * fy)
  }));
}

export function extractPlaneShapeSliders(corners, rect) {
  const r = rect ?? { x: 0, y: 0, width: 1600, height: 900 };
  if (!Array.isArray(corners) || corners.length !== 4) {
    return { horizonPct: 56, pinchPct: 50, tiltDeg: 0 };
  }
  const [tl, tr, br, bl] = corners;
  const farMidY = (tl.y + tr.y) * 0.5;
  const farW = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const nearW = Math.max(20, Math.hypot(br.x - bl.x, br.y - bl.y));
  const farAng = Math.atan2(tr.y - tl.y, tr.x - tl.x);
  const nearAng = Math.atan2(br.y - bl.y, br.x - bl.x);
  const avgAng = (farAng + nearAng) * 0.5;
  const horizonPct = Math.round(Math.min(88, Math.max(4, ((farMidY - r.y) / Math.max(1, r.height)) * 100)));
  const pinchPct = Math.round(Math.min(120, Math.max(8, (farW / nearW) * 100)));
  const tiltDeg = Math.round(Math.min(35, Math.max(-35, (avgAng * 180) / Math.PI)));
  return { horizonPct, pinchPct, tiltDeg };
}

export function applyPlaneShapePatch(corners, rect, patch) {
  const r = rect ?? { x: 0, y: 0, width: 1600, height: 900 };
  if (!Array.isArray(corners) || corners.length !== 4) return corners;
  const [tl, tr, br, bl] = corners;
  const cur = extractPlaneShapeSliders(corners, r);
  const horizonPct = patch.horizonPct ?? cur.horizonPct;
  const pinchPct = patch.pinchPct ?? cur.pinchPct;
  const tiltDeg = patch.tiltDeg ?? cur.tiltDeg;

  const farMidX = (tl.x + tr.x) * 0.5;
  const farMidY = (tl.y + tr.y) * 0.5;
  const nearMidX = (bl.x + br.x) * 0.5;
  const nearMidY = (bl.y + br.y) * 0.5;

  const pivotX = (farMidX + nearMidX) * 0.5;
  const pivotY = (farMidY + nearMidY) * 0.5;

  const nearW = Math.max(20, Math.hypot(br.x - bl.x, br.y - bl.y));
  const farW = Math.max(16, nearW * (pinchPct / 100));

  const targetFarMidY = patch.horizonPct !== undefined ? r.y + (r.height * horizonPct) / 100 : farMidY;
  const depthSpan = Math.max(24, Math.hypot(nearMidX - farMidX, nearMidY - targetFarMidY));
  const rollRad = (tiltDeg * Math.PI) / 180;
  const tx = Math.cos(rollRad);
  const ty = Math.sin(rollRad);
  const nx = -ty;
  const ny = tx;

  const newFarMidX = patch.horizonPct !== undefined ? farMidX : pivotX - nx * (depthSpan * 0.5);
  const newFarMidY = patch.horizonPct !== undefined ? targetFarMidY : pivotY - ny * (depthSpan * 0.5);
  const newNearMidX = patch.horizonPct !== undefined ? nearMidX : pivotX + nx * (depthSpan * 0.5);
  const newNearMidY = patch.horizonPct !== undefined ? nearMidY : pivotY + ny * (depthSpan * 0.5);

  const halfFar = farW * 0.5;
  const halfNear = nearW * 0.5;

  const next = [
    { x: Math.round(newFarMidX - tx * halfFar), y: Math.round(newFarMidY - ty * halfFar) },
    { x: Math.round(newFarMidX + tx * halfFar), y: Math.round(newFarMidY + ty * halfFar) },
    { x: Math.round(newNearMidX + tx * halfNear), y: Math.round(newNearMidY + ty * halfNear) },
    { x: Math.round(newNearMidX - tx * halfNear), y: Math.round(newNearMidY - ty * halfNear) }
  ];
  return isQuadConvex(next) ? next : corners;
}

export class StagecraftStudioApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "stagecraft-25d-studio",
    classes: ["stagecraft-app", "stagecraft-studio"],
    window: {
      title: "Stagecraft 2.5D",
      icon: "fa-solid fa-cube",
      resizable: true,
      minimizable: true
    },
    position: { width: 356, height: 520 },
    actions: {
      switchTab: StagecraftStudioApp._onSwitchTab,
      toggleMode: StagecraftStudioApp._onToggleMode,
      openMinimap: StagecraftStudioApp._onOpenMinimap,
      pickBackgroundPhoto: StagecraftStudioApp._onPickBackgroundPhoto,
      selectPlane: StagecraftStudioApp._onSelectPlane,
      addPlane: StagecraftStudioApp._onAddPlane,
      resetPlaneCorners: StagecraftStudioApp._onResetPlaneCorners,
      deletePlane: StagecraftStudioApp._onDeletePlane,
      applyPreset: StagecraftStudioApp._onApplyPreset,
      syncMapRatio: StagecraftStudioApp._onSyncMapRatio,
      clearWalkable: StagecraftStudioApp._onClearWalkable,
      uploadPngMask: StagecraftStudioApp._onUploadPngMask,
      focusMask: StagecraftStudioApp._onFocusMask,
      deleteMask: StagecraftStudioApp._onDeleteMask,
      sampleHorizon: StagecraftStudioApp._onSampleHorizon,
      addPlaneLight: StagecraftStudioApp._onAddPlaneLight,
      deletePlaneLight: StagecraftStudioApp._onDeletePlaneLight,
      testWobble: StagecraftStudioApp._onTestWobble,
      testFlip: StagecraftStudioApp._onTestFlip,
      testProne: StagecraftStudioApp._onTestProne,
      testFade: StagecraftStudioApp._onTestFade,
      nudgeToken: StagecraftStudioApp._onNudgeToken,
      nudgeElev: StagecraftStudioApp._onNudgeElev
    }
  };

  static PARTS = {
    body: { template: "modules/stagecraft-25d/templates/studio.hbs" }
  };

  constructor(controller, options = {}) {
    super(options);
    this.controller = controller;
    this.activeTab = "planes";
    this.selectedPlaneId = null;
    this._saveTimer = null;
    this._pendingConfig = null;
    this._renderAbort = null;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const config = getSceneConfig(canvas?.scene);

    if (!this.selectedPlaneId || !config.planes.some((p) => p.id === this.selectedPlaneId)) {
      this.selectedPlaneId = config.planes[0]?.id ?? null;
    }
    const activePlane = config.planes.find((p) => p.id === this.selectedPlaneId) ?? config.planes[0] ?? null;
    const shapeSliders = extractPlaneShapeSliders(activePlane?.corners, getSceneRect());
    const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
    const gridUnits = canvas?.scene?.grid?.units || "ft";
    const spanDist = Math.round((Number(activePlane?.worldWidth) || 8) * gridDist * 10) / 10;
    const spanSlider = {
      min: gridDist,
      max: Math.max(gridDist * 40, Math.ceil(spanDist * 1.5)),
      step: Math.max(1, Number((gridDist * 0.5).toFixed(1))),
      value: spanDist,
      label: formatDistanceSpan(activePlane?.worldWidth || 8, gridDist, gridUnits),
      units: gridUnits
    };
    const editorMode = this.controller.canvasEditor?.mode ?? EDITOR_MODES.NONE;
    const linkedSet = new Set((activePlane?.links ?? []).map((l) => l.targetPlaneId ?? l));

    let selectedToken = null;
    const tok = canvas?.tokens?.controlled?.[0];
    if (tok) {
      const stage = this.controller.stageRenderer;
      const cx = tok.x + (tok.w || 100) * 0.5;
      const cy = tok.y + (tok.h || 100) * 0.5;
      const elev = Number(tok.document?.elevation) || 0;
      const match = resolveTokenPlane(cx, cy, elev, stage.planes, stage.getCutout(tok.id)?.lastPlaneId);
      const depth = match ? Number(match.depth.toFixed(2)) : 0.5;
      selectedToken = {
        id: tok.id,
        name: tok.name,
        depth,
        depthPct: `${Math.round(depth * 100)}%`,
        elevLabel: `${elev >= 0 ? "+" : ""}${elev}ft`
      };
    }

    return {
      ...context,
      config,
      activePlane,
      shapeSliders,
      spanSlider,
      selectedToken,
      isPlanesTab: this.activeTab === "planes",
      isDepthTab: this.activeTab === "depth",
      isLightingTab: this.activeTab === "lighting",
      isCutoutsTab: this.activeTab === "cutouts",
      isPlaneMode: editorMode === EDITOR_MODES.PLANE,
      isPlanePickMode: editorMode === EDITOR_MODES.PLANE_PICK,
      isWalkTraceMode: editorMode === EDITOR_MODES.WALKABLE_TRACE,
      hasWalkablePolygon: Array.isArray(activePlane?.walkablePolygon) && activePlane.walkablePolygon.length >= 3,
      isMaskPolyMode: editorMode === EDITOR_MODES.MASK_POLYGON,
      isMaskEditMode: editorMode === EDITOR_MODES.MASK_EDIT,
      isLightMode: editorMode === EDITOR_MODES.LIGHT,
      planes: config.planes.map((p) => ({ ...p, selected: p.id === activePlane?.id })),
      otherPlanes: config.planes
        .filter((p) => p.id !== activePlane?.id)
        .map((p) => ({ id: p.id, name: p.name, linked: linkedSet.has(p.id) })),
      canDeletePlane: config.planes.length > 1,
      isSlopeV: (activePlane?.slopeAxis ?? "v") === "v",
      isSlopeU: activePlane?.slopeAxis === "u",
      isReflWater: activePlane?.reflection?.type === REFLECTION_TYPES.WATER,
      isReflFloor: activePlane?.reflection?.type === REFLECTION_TYPES.FLOOR,
      isReflMarble: activePlane?.reflection?.type === REFLECTION_TYPES.MARBLE,
      isReflWet: activePlane?.reflection?.type === REFLECTION_TYPES.WET_STREET,
      masks: config.occlusionMasks ?? [],
      planeLights: (config.planeLights ?? []).map((l) => ({
        ...l,
        isFlickerNone: !l.flicker || l.flicker === "none",
        isFlickerTorch: l.flicker === "torch",
        isFlickerNeon: l.flicker === "neon",
        isFlickerPulse: l.flicker === "pulse"
      }))
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const root = this.element;
    if (!root) return;

    // abort previous listeners or appv2 partial renders stack them infinitely
    this._renderAbort?.abort();
    this._renderAbort = new AbortController();
    const { signal } = this._renderAbort;

    const tablist = root.querySelector('[role="tablist"]');
    const tabs = Array.from(root.querySelectorAll('[role="tab"]'));
    tablist?.addEventListener("keydown", (ev) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx === -1) return;
      let next = null;
      if (ev.key === "ArrowRight") next = (idx + 1) % tabs.length;
      else if (ev.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = tabs.length - 1;
      if (next !== null) {
        ev.preventDefault();
        tabs[next].focus();
        tabs[next].click();
      }
    }, { signal });

    for (const r of root.querySelectorAll('input[type="range"]')) {
      const sync = () => {
        r.style.setProperty("--attr-min", r.min || "0");
        r.style.setProperty("--attr-max", r.max || "100");
        r.style.setProperty("--control-value", r.value);
        const formatted = this._formatRangeOutput(r.id, r.value);
        r.setAttribute("aria-valuetext", formatted);
        const out = root.querySelector(`output[for="${r.id}"]`);
        if (out) out.textContent = formatted;
      };
      sync();
      r.addEventListener("input", sync, { signal });
    }

    // stop summary checkbox from collapsing the <details> on click
    for (const cb of root.querySelectorAll('summary input[type="checkbox"]')) {
      cb.addEventListener("click", (ev) => ev.stopPropagation(), { signal });
    }

    // live depth scrubber walks selected token toward/away from horizon smoothly
    const depthSlider = root.querySelector('[data-token-depth="true"]');
    if (depthSlider) {
      let depthTimer = null;
      const commitDepth = async () => {
        const tok = canvas?.tokens?.controlled?.[0];
        if (!tok) return;
        await this.controller.planeNav.setTokenDepth(tok, {
          depth: Number(depthSlider.value),
          planeId: this.selectedPlaneId
        });
      };
      depthSlider.addEventListener("input", () => {
        clearTimeout(depthTimer);
        depthTimer = setTimeout(commitDepth, 110);
      }, { signal });
      depthSlider.addEventListener("change", () => {
        clearTimeout(depthTimer);
        commitDepth();
      }, { signal });
      signal.addEventListener("abort", () => clearTimeout(depthTimer), { once: true });
    }

    root.addEventListener("input", (ev) => this._handleFieldMutation(ev, true), { signal });
    root.addEventListener("change", (ev) => this._handleFieldMutation(ev, false), { signal });
  }

  // patch depth slider & elev badge in place so WASD updates live without nuking slider drag
  syncSelectedTokenReadout() {
    const root = this.element;
    if (!this.rendered || !root) return;
    const tok = canvas?.tokens?.controlled?.[0];
    if (!tok) return;

    const slider = root.querySelector('[data-token-depth="true"]');
    if (slider && document.activeElement !== slider) {
      const stage = this.controller.stageRenderer;
      const cx = tok.x + (tok.w || 100) * 0.5;
      const cy = tok.y + (tok.h || 100) * 0.5;
      const elev = Number(tok.document?.elevation) || 0;
      const match = resolveTokenPlane(cx, cy, elev, stage.planes, stage.getCutout(tok.id)?.lastPlaneId);
      if (match) {
        const d = Number(match.depth.toFixed(2));
        slider.value = String(d);
        slider.style.setProperty("--control-value", String(d));
        const out = root.querySelector('output[for="sc-tok-depth"]');
        if (out) out.textContent = `${Math.round(d * 100)}%`;
      }
      const elevEl = root.querySelector('[data-token-elev="true"]');
      if (elevEl) elevEl.textContent = `${elev >= 0 ? "+" : ""}${elev}ft`;
    }
  }

  async _onClose(options) {
    this._renderAbort?.abort();
    this._renderAbort = null;
    clearTimeout(this._saveTimer);
    await this._flushPendingConfig();
    return super._onClose(options);
  }

  _formatRangeOutput(id, val) {
    if (id === "sc-tok-depth") return `${Math.round(Number(val) * 100)}%`;
    if (id === "sc-plane-span") {
      const units = canvas?.scene?.grid?.units || "ft";
      const n = Math.round(Number(val) * 10) / 10;
      return `${Number.isInteger(n) ? n : n.toFixed(1)} ${units}`;
    }
    if (id === "sc-shape-horizon" || id === "sc-shape-pinch") return `${Math.round(Number(val))}%`;
    if (id === "sc-shape-tilt") return `${Math.round(Number(val))}°`;
    if (id === "sc-plane-margin") return `${Math.round(Number(val))}px`;
    if (id === "sc-plane-refscale" || id === "sc-plane-far" || id === "sc-plane-deform") return `${Number(val).toFixed(2)}×`;
    if (id === "sc-sun-az" || id === "sc-sun-alt") return `${Math.round(Number(val))}°`;
    if (id === "sc-fade-ms") return `${Math.round(Number(val))}ms`;
    if (id === "sc-refl-blur" || id === "sc-dof-far" || id === "sc-dof-near" || id === "sc-sun-soft" || id === "sc-border-w" || id === "sc-hop-h") {
      return `${val}px`;
    }
    return String(val);
  }

  _readInputValue(el) {
    if (el.type === "checkbox") return Boolean(el.checked);
    if (el.type === "number" || el.type === "range") {
      const n = Number(el.value);
      return Number.isNaN(n) ? 0 : n;
    }
    return el.value;
  }

  _handleFieldMutation(event, isLiveInput) {
    const el = event.target;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement) || !canvas?.scene) return;
    // don't nuke focus mid-typing
    if (isLiveInput && el.type === "text") return;

    const draft = deepCloneSafe(this._pendingConfig ?? getSceneConfig(canvas.scene));
    let mutated = false;

    if (el.dataset.path) {
      setNestedProp(draft, el.dataset.path, this._readInputValue(el));
      mutated = true;
    } else if (el.dataset.spanSlider) {
      const plane = draft.planes.find((p) => p.id === this.selectedPlaneId) ?? draft.planes[0];
      if (plane) {
        const gridDist = Math.max(0.5, Number(canvas?.scene?.grid?.distance) || 5);
        const sized = computeCalibratedGridFromSpan(this._readInputValue(el), gridDist, plane.worldWidth, plane.worldHeight);
        plane.worldWidth = sized.worldWidth;
        plane.worldHeight = sized.worldHeight;
        const wInput = this.element?.querySelector('[data-plane-prop="worldWidth"]');
        const hInput = this.element?.querySelector('[data-plane-prop="worldHeight"]');
        if (wInput) wInput.value = String(sized.worldWidth);
        if (hInput) hInput.value = String(sized.worldHeight);
        mutated = true;
      }
    } else if (el.dataset.planeProp) {
      const plane = draft.planes.find((p) => p.id === this.selectedPlaneId) ?? draft.planes[0];
      if (plane) { setNestedProp(plane, el.dataset.planeProp, this._readInputValue(el)); mutated = true; }
    } else if (el.dataset.shapeProp) {
      const plane = draft.planes.find((p) => p.id === this.selectedPlaneId) ?? draft.planes[0];
      if (plane) {
        plane.corners = applyPlaneShapePatch(plane.corners, getSceneRect(), {
          [el.dataset.shapeProp]: this._readInputValue(el)
        });
        mutated = true;
      }
    } else if (el.dataset.linkPlaneId) {
      const plane = draft.planes.find((p) => p.id === this.selectedPlaneId) ?? draft.planes[0];
      if (plane) {
        const targetId = el.dataset.linkPlaneId;
        const filtered = (plane.links ?? []).filter((l) => (l.targetPlaneId ?? l) !== targetId);
        if (el.checked) filtered.push({ targetPlaneId: targetId });
        plane.links = filtered;
        mutated = true;
      }
    } else if (el.dataset.maskProp && el.dataset.maskId) {
      const mask = draft.occlusionMasks.find((m) => m.id === el.dataset.maskId);
      if (mask) { mask[el.dataset.maskProp] = this._readInputValue(el); mutated = true; }
    } else if (el.dataset.lightProp && el.dataset.lightId) {
      const light = draft.planeLights.find((l) => l.id === el.dataset.lightId);
      if (light) { light[el.dataset.lightProp] = this._readInputValue(el); mutated = true; }
    }

    if (!mutated) return;

    this._pendingConfig = draft;
    this.controller.stageRenderer.applyTransientConfig(draft);
    if (
      el.dataset.shapeProp
      || el.dataset.spanSlider
      || el.dataset.planeProp === "worldWidth"
      || el.dataset.planeProp === "worldHeight"
      || el.dataset.planeProp === "depthCurve"
      || el.dataset.planeProp === "horizonMarginPx"
      || el.dataset.planeProp === "unbounded"
    ) {
      this.controller.canvasEditor?.redraw();
      this.controller.canvasEditor?.syncHudSpanSlider?.();
    }

    clearTimeout(this._saveTimer);
    if (isLiveInput) this._saveTimer = setTimeout(() => this._flushPendingConfig(), 260);
    else this._flushPendingConfig();
  }

  async _flushPendingConfig() {
    if (!this._pendingConfig || !canvas?.scene) return;
    const toSave = this._pendingConfig;
    this._pendingConfig = null;
    await saveSceneConfig(toSave, canvas.scene);
  }

  static _onSwitchTab(_ev, target) {
    this.activeTab = target.dataset.tab || "planes";
    this.render();
  }

  static _onToggleMode(_ev, target) {
    const req = target.dataset.mode || EDITOR_MODES.NONE;
    const next = this.controller.canvasEditor?.mode === req ? EDITOR_MODES.NONE : req;
    this.controller.setEditorMode(next, this.selectedPlaneId);
    this.render();
  }

  static _onOpenMinimap() {
    this.controller.openMinimap();
  }

  static _onPickBackgroundPhoto() {
    const FP = getFilePickerClass();
    if (!FP) return;
    new FP({
      type: "imagevideo",
      current: canvas?.scene?.background?.src || "",
      callback: async (path) => {
        if (!path) return;
        await this.controller.dragDrop.applyAsPhotoScene(path);
        this.render();
      }
    }).browse();
  }

  static _onSelectPlane(_ev, target) {
    this.selectedPlaneId = target.dataset.planeId;
    if (this.controller.canvasEditor) {
      this.controller.canvasEditor.selectedPlaneId = this.selectedPlaneId;
      this.controller.canvasEditor.redraw();
    }
    this.render();
  }

  static async _onAddPlane() {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    const r = getSceneRect();
    const n = cfg.planes.length + 1;
    const newPlane = createDefaultPlane(r, {
      name: `Plane ${n}`,
      unbounded: false,
      color: n % 2 === 0 ? "#a855f7" : "#34d399",
      baseElevation: n === 2 ? 10 : (n - 1) * 5,
      slopeEndElevation: n === 2 ? 10 : (n - 1) * 5,
      corners: [
        { x: Math.round(r.x + r.width * 0.34), y: Math.round(r.y + r.height * 0.34) },
        { x: Math.round(r.x + r.width * 0.66), y: Math.round(r.y + r.height * 0.34) },
        { x: Math.round(r.x + r.width * 0.78), y: Math.round(r.y + r.height * 0.56) },
        { x: Math.round(r.x + r.width * 0.22), y: Math.round(r.y + r.height * 0.56) }
      ]
    });
    cfg.planes.push(newPlane);
    this.selectedPlaneId = newPlane.id;
    await saveSceneConfig(cfg, canvas.scene);
    this.controller.setEditorMode(EDITOR_MODES.PLANE, newPlane.id);
    this.render();
  }

  static async _onApplyPreset(_ev, target) {
    if (!canvas?.scene) return;
    const preset = target.dataset.preset || "street";
    const cfg = getSceneConfig(canvas.scene);
    const plane = cfg.planes.find((p) => p.id === this.selectedPlaneId) ?? cfg.planes[0];
    if (!plane) return;
    plane.corners = buildPlanePresetCorners(preset, getSceneRect());
    await saveSceneConfig(cfg, canvas.scene);
    this.render();
  }

  static async _onSyncMapRatio() {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    const plane = cfg.planes.find((p) => p.id === this.selectedPlaneId) ?? cfg.planes[0];
    if (!plane) return;
    const maxAxis = Math.max(8, Number(plane.worldWidth) || 16, Number(plane.worldHeight) || 12);
    const sized = computeMapRatioGridSize(getSceneRect(), maxAxis);
    plane.worldWidth = sized.worldWidth;
    plane.worldHeight = sized.worldHeight;
    await saveSceneConfig(cfg, canvas.scene);
    this.render();
  }

  static async _onClearWalkable() {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    const plane = cfg.planes.find((p) => p.id === this.selectedPlaneId) ?? cfg.planes[0];
    if (!plane) return;
    plane.walkablePolygon = [];
    await saveSceneConfig(cfg, canvas.scene);
    this.controller.canvasEditor?.redraw();
    this.render();
  }

  static async _onResetPlaneCorners() {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    const plane = cfg.planes.find((p) => p.id === this.selectedPlaneId) ?? cfg.planes[0];
    if (!plane) return;
    plane.corners = createDefaultPlane(getSceneRect()).corners;
    await saveSceneConfig(cfg, canvas.scene);
    this.render();
  }

  static async _onDeletePlane() {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    if (cfg.planes.length <= 1) return;
    cfg.planes = cfg.planes.filter((p) => p.id !== this.selectedPlaneId);
    this.selectedPlaneId = cfg.planes[0]?.id ?? null;
    await saveSceneConfig(cfg, canvas.scene);
    this.render();
  }

  static _onUploadPngMask() {
    const FP = getFilePickerClass();
    if (!FP) return;
    new FP({
      type: "image",
      callback: async (path) => {
        if (!path) return;
        const r = getSceneRect();
        const name = path.split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
        await this.controller.dragDrop.handleImageAction(
          path,
          name,
          { x: r.x + r.width * 0.5, y: r.y + r.height * 0.72 },
          "occlusion"
        );
        this.render();
      }
    }).browse();
  }

  static _onFocusMask(_ev, target) {
    this.controller.setEditorMode(EDITOR_MODES.MASK_EDIT, target.dataset.maskId);
    this.render();
  }

  static async _onDeleteMask(_ev, target) {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    cfg.occlusionMasks = cfg.occlusionMasks.filter((m) => m.id !== target.dataset.maskId);
    await saveSceneConfig(cfg, canvas.scene);
    this.render();
  }

  static async _onSampleHorizon() {
    if (!canvas?.scene) return;
    const stage = this.controller.stageRenderer;
    await stage.ambientSampler.loadSceneBackground(canvas.scene);
    const plane = stage.planesById.get(this.selectedPlaneId) ?? stage.planes[0];
    const sampled = plane ? stage.ambientSampler.sampleHorizonColor(plane) : null;
    if (!sampled) return ui?.notifications?.warn("Could not sample horizon (check CORS).");
    const cfg = getSceneConfig(canvas.scene);
    cfg.atmosphere.horizonColor = sampled;
    await saveSceneConfig(cfg, canvas.scene);
    this.render();
  }

  static async _onAddPlaneLight() {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    cfg.planeLights.push(createDefaultPlaneLight({
      name: `Light ${cfg.planeLights.length + 1}`,
      planeId: this.selectedPlaneId || cfg.planes[0]?.id || "",
      u: 0.5,
      v: 0.55
    }));
    await saveSceneConfig(cfg, canvas.scene);
    this.controller.setEditorMode(EDITOR_MODES.LIGHT);
    this.render();
  }

  static async _onDeletePlaneLight(_ev, target) {
    if (!canvas?.scene) return;
    const cfg = getSceneConfig(canvas.scene);
    cfg.planeLights = cfg.planeLights.filter((l) => l.id !== target.dataset.lightId);
    await saveSceneConfig(cfg, canvas.scene);
    this.render();
  }

  static _onTestWobble() {
    const tok = canvas?.tokens?.controlled?.[0];
    if (!tok) return ui?.notifications?.warn("Select a token first.");
    this.controller.triggerHitWobble(tok, 1.0);
  }

  static _onTestFlip() {
    const tok = canvas?.tokens?.controlled?.[0];
    if (!tok) return ui?.notifications?.warn("Select a token first.");
    const c = this.controller.stageRenderer.getCutout(tok.id);
    if (c) c.triggerCardFlip(!c.targetFacingLeft, c.targetShowingBack);
  }

  static async _onTestProne() {
    const tok = canvas?.tokens?.controlled?.[0];
    if (!tok) return ui?.notifications?.warn("Select a token first.");
    await tok.document.setFlag(MODULE_ID, "forceProne", !tok.document.getFlag(MODULE_ID, "forceProne"));
  }

  static _onTestFade() {
    const tok = canvas?.tokens?.controlled?.[0];
    if (!tok) return ui?.notifications?.warn("Select a token first.");
    const c = this.controller.stageRenderer.getCutout(tok.id);
    if (!c) return;
    c.fadeAlpha = 0;
    c.triggerFade(1);
  }

  static async _onNudgeToken(_ev, target) {
    const tok = canvas?.tokens?.controlled?.[0];
    if (!tok?.isOwner) return;
    const stage = this.controller.stageRenderer;
    const res = computePerspectiveStep({
      canvasX: tok.x + (tok.w || 100) * 0.5,
      canvasY: tok.y + (tok.h || 100) * 0.5,
      elevation: Number(tok.document.elevation) || 0,
      dvSquares: Number(target.dataset.dv) || 0,
      compiledPlanes: stage.planes,
      preferredPlaneId: stage.getCutout(tok.id)?.lastPlaneId,
      clampToPlane: stage.config?.navigation?.clampToPlane !== false
    });
    if (!res) return;
    await tok.document.update({
      x: Math.round(res.x - (tok.w || 100) * 0.5),
      y: Math.round(res.y - (tok.h || 100) * 0.5)
    }, { stagecraftNav: true });
    this.render();
  }

  static async _onNudgeElev(_ev, target) {
    const tok = canvas?.tokens?.controlled?.[0];
    if (!tok?.isOwner) return;
    const delta = Number(target.dataset.delev) || 0;
    await tok.document.update({ elevation: (Number(tok.document.elevation) || 0) + delta }, { stagecraftNav: true });
    this.render();
  }
}
