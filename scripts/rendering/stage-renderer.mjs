// DO NOT mount raw PIXI.Container into canvas.primary or foundry turns the whole scene gray lmao
// stage sits safely in canvas.environment between primary & effects; editor lives on canvas.controls

import { getSceneConfig } from "../core/scene-data.mjs";
import { getSceneBackgroundSprite, getSceneRect, loadTextureSafe } from "../core/foundry-compat.mjs";
import { assignExactDepthOrder, compilePlanes, computeDepthSortKey, resolveTokenPlane } from "../math/plane-solver.mjs";
import { AmbientColorSampler, evaluateLightFlicker } from "./ambient-sampler.mjs";
import { CutoutActor } from "./cutout-actor.mjs";
import { hexToRgbArray, rgbArrayToInt } from "./shaders.mjs";

export class StageRenderer {
  constructor() {
    this.config = null;
    this.planes = [];
    this.planesById = new Map();
    this.cutouts = new Map();
    this.maskEntries = new Map();
    this.planeLightMeshes = [];
    this.reflectionPlaneContainers = new Map();
    this._previewCutouts = new Map();

    this.ambientSampler = new AmbientColorSampler();

    this.rootContainer = null;
    this.planeLightsLayer = null;
    this.tacticalLayer = null;
    this.reflectionsLayer = null;
    this.shadowsLayer = null;
    this.depthLayer = null;
    this.editorLayer = null;

    this._radialLightTexture = null;
    this._mounted = false;
    this._stageActive = false;
    this._mountSeq = 0;
    this._timeSec = 0;
    this._errorCount = 0;
    this._tickBound = this._onTick.bind(this);
    this._lastMaskSig = "";
    this._lastLightSig = "";
    this._lastPlaneSig = "";
    this._horizonSampledSrc = null;
    this._depthItemsScratch = [];

    this.tacticalProjector = null;
    this.canvasEditor = null;
  }

  async mount() {
    if (!canvas?.ready) return;
    this.unmount();
    const mySeq = ++this._mountSeq;

    try {
      this.config = getSceneConfig(canvas.scene);
      this._rebuildPlanes();
      this._errorCount = 0;

      this._mountEditorOverlay();
      this._mounted = true;

      // zero overhead on normal 2d scenes
      if (this.config.enabled) await this._activateStage(mySeq);
    } catch (err) {
      console.error("[stagecraft-25d] mount blew up, rolling back:", err);
      this.unmount();
    }
  }

  _resolveStageParent() {
    if (canvas?.environment && typeof canvas.environment.addChild === "function") {
      return { parent: canvas.environment, betweenPrimaryAndEffects: true };
    }
    if (canvas?.tokens && typeof canvas.tokens.addChild === "function") {
      return { parent: canvas.tokens, betweenPrimaryAndEffects: false };
    }
    if (canvas?.interface && typeof canvas.interface.addChild === "function") {
      return { parent: canvas.interface, betweenPrimaryAndEffects: false };
    }
    return null;
  }

  _mountEditorOverlay() {
    // controls layer sits above fog/lighting/tokens so handles never go blind
    const host = canvas?.controls ?? canvas?.interface ?? canvas?.stage;
    if (!host || typeof host.addChild !== "function") return;

    this.editorLayer = new PIXI.Container();
    this.editorLayer.name = "stagecraft-25d-editor";
    this.editorLayer.zIndex = 999999;
    this.editorLayer.eventMode = "none";
    host.addChild(this.editorLayer);
    if (host.sortableChildren) host.sortDirty = true;

    this.canvasEditor?.attach(this.editorLayer, this);
  }

  async _activateStage(mySeq) {
    if (this._stageActive || !canvas?.ready) return;
    const resolved = this._resolveStageParent();
    if (!resolved) return;

    this._radialLightTexture = this._createRadialLightTexture();

    this.rootContainer = new PIXI.Container();
    this.rootContainer.name = "stagecraft-25d-stage";
    this.rootContainer.sortableChildren = true;
    this.rootContainer.eventMode = "none";

    this.planeLightsLayer = new PIXI.Container();
    this.planeLightsLayer.zIndex = -10000;

    this.tacticalLayer = new PIXI.Container();
    this.tacticalLayer.zIndex = -8000;

    this.reflectionsLayer = new PIXI.Container();
    this.reflectionsLayer.zIndex = -6000;

    this.shadowsLayer = new PIXI.Container();
    this.shadowsLayer.zIndex = -4000;

    this.depthLayer = new PIXI.Container();
    this.depthLayer.zIndex = 0;
    this.depthLayer.sortableChildren = true;

    this.rootContainer.addChild(
      this.planeLightsLayer,
      this.tacticalLayer,
      this.reflectionsLayer,
      this.shadowsLayer,
      this.depthLayer
    );

    const { parent, betweenPrimaryAndEffects } = resolved;
    if (betweenPrimaryAndEffects) {
      const primaryIdx = parent.children.indexOf(canvas.primary);
      const effectsIdx = parent.children.indexOf(canvas.effects);
      const pZ = Number(canvas.primary?.zIndex) || 0;
      const eZ = Number(canvas.effects?.zIndex);
      if (parent.sortableChildren && Number.isFinite(eZ) && eZ > pZ) {
        this.rootContainer.zIndex = (pZ + eZ) * 0.5;
        parent.addChild(this.rootContainer);
        parent.sortDirty = true;
      } else if (primaryIdx >= 0) {
        this.rootContainer.zIndex = pZ;
        const insertAt = effectsIdx > primaryIdx ? effectsIdx : primaryIdx + 1;
        parent.addChildAt(this.rootContainer, Math.min(insertAt, parent.children.length));
      } else {
        parent.addChild(this.rootContainer);
      }
    } else {
      this.rootContainer.zIndex = -100;
      parent.addChild(this.rootContainer);
      if (parent.sortableChildren) parent.sortDirty = true;
    }

    this._stageActive = true;

    if (this.config?.ambientSampling?.enabled || this.config?.atmosphere?.autoSampleHorizon) {
      await this.ambientSampler.loadSceneBackground(canvas.scene);
      if (mySeq !== this._mountSeq || !this._stageActive) return;
    }

    this._syncReflectionPlaneMasks();
    await this._syncOcclusionMasks(true);
    if (mySeq !== this._mountSeq || !this._stageActive) return;

    this._syncPlaneLights(true);
    this._syncTokens();

    if (this.config.atmosphere?.autoSampleHorizon && this.planes[0]) {
      const bgSrc = canvas.scene?.background?.src || "";
      if (bgSrc && this._horizonSampledSrc !== bgSrc) {
        const sampled = this.ambientSampler.sampleHorizonColor(this.planes[0]);
        if (sampled) {
          this.config.atmosphere.horizonColor = sampled;
          this._horizonSampledSrc = bgSrc;
        }
      }
    }

    this.tacticalProjector?.attach(this.tacticalLayer, this);
    this._syncFlatGridVisibility();
    canvas.app?.ticker?.add(this._tickBound);
  }

  _syncFlatGridVisibility() {
    const flatGrid = canvas?.interface?.grid;
    if (!flatGrid) return;
    const shouldHide = Boolean(this._stageActive && this.config?.enabled && this.config?.tacticalOverlay?.hideFlatGrid !== false);
    if (shouldHide) {
      if (this._savedFlatGridAlpha === undefined) this._savedFlatGridAlpha = flatGrid.alpha;
      flatGrid.alpha = 0;
    } else if (this._savedFlatGridAlpha !== undefined) {
      flatGrid.alpha = this._savedFlatGridAlpha;
      this._savedFlatGridAlpha = undefined;
    }
  }

  _deactivateStage() {
    this._stageActive = false;
    this._syncFlatGridVisibility();
    canvas?.app?.ticker?.remove(this._tickBound);
    this.tacticalProjector?.detach();

    for (const actor of this.cutouts.values()) actor.destroy();
    this.cutouts.clear();

    for (const pActor of this._previewCutouts.values()) pActor.destroy();
    this._previewCutouts.clear();

    this._clearOcclusionMasks();
    this._clearPlaneLights();
    this._clearReflectionPlaneContainers();

    if (this.rootContainer) {
      this.rootContainer.parent?.removeChild(this.rootContainer);
      this.rootContainer.destroy({ children: true });
      this.rootContainer = null;
    }

    if (this._radialLightTexture && this._radialLightTexture !== PIXI.Texture.EMPTY) {
      this._radialLightTexture.destroy(true);
    }
    this._radialLightTexture = null;
    this.planeLightsLayer = null;
    this.tacticalLayer = null;
    this.reflectionsLayer = null;
    this.shadowsLayer = null;
    this.depthLayer = null;
    this._lastMaskSig = "";
    this._lastLightSig = "";
    this._lastPlaneSig = "";
  }

  unmount() {
    this._mountSeq++;
    this._mounted = false;
    this._deactivateStage();

    this.canvasEditor?.detach();
    if (this.editorLayer) {
      this.editorLayer.parent?.removeChild(this.editorLayer);
      this.editorLayer.destroy({ children: true });
      this.editorLayer = null;
    }
  }

  async reloadConfig(overrideConfig = null) {
    if (!this._mounted) return;
    const mySeq = ++this._mountSeq;
    this.config = overrideConfig ?? getSceneConfig(canvas.scene);
    this._rebuildPlanes();

    if (!this.config.enabled) {
      if (this._stageActive) this._deactivateStage();
      this.canvasEditor?.redraw();
      return;
    }

    if (!this._stageActive) {
      await this._activateStage(mySeq);
      this.canvasEditor?.redraw();
      return;
    }

    this._syncReflectionPlaneMasks();
    await this._syncOcclusionMasks(false);
    if (mySeq !== this._mountSeq) return;
    this._syncPlaneLights(false);
    this._syncTokens();
    this._syncFlatGridVisibility();
    this.tacticalProjector?.refresh();
    this.canvasEditor?.redraw();
  }

  applyTransientConfig(draftConfig) {
    if (!this._mounted) return;
    this.config = draftConfig;
    this._rebuildPlanes();

    if (!draftConfig.enabled) {
      if (this._stageActive) this._deactivateStage();
      this.canvasEditor?.redraw();
      return;
    }

    if (!this._stageActive) {
      this._activateStage(++this._mountSeq).then(() => this.canvasEditor?.redraw());
      return;
    }

    this._syncReflectionPlaneMasks();
    this._syncPlaneLights(true);
    this._syncOcclusionDepthKeys();
    this._syncFlatGridVisibility();
    this.tacticalProjector?.refresh();
  }

  _rebuildPlanes() {
    this.planes = compilePlanes(this.config, canvas?.grid?.size || 100);
    this.planesById.clear();
    for (const p of this.planes) this.planesById.set(p.id, p);
  }

  _clearReflectionPlaneContainers() {
    for (const entry of this.reflectionPlaneContainers.values()) {
      entry.container.mask = null;
      entry.container.destroy({ children: false });
      entry.maskGfx.destroy();
    }
    this.reflectionPlaneContainers.clear();
  }

  _syncReflectionPlaneMasks() {
    if (!this.reflectionsLayer) return;

    const sceneRect = getSceneRect();
    let sig = `${sceneRect.x},${sceneRect.y},${sceneRect.width},${sceneRect.height}|`;
    for (const p of this.planes) {
      if (!p.data.reflection?.enabled) continue;
      const c = p.corners;
      const wp = p.data.walkablePolygon ?? [];
      sig += `${p.id}:${p.unbounded}:${p.horizonMarginPx}:${c[0].x},${c[0].y},${c[1].x},${c[1].y},${c[2].x},${c[2].y},${c[3].x},${c[3].y}:${wp.length}|`;
    }
    if (sig === this._lastPlaneSig) return;
    this._lastPlaneSig = sig;

    for (const actor of this.cutouts.values()) {
      actor.reflectionContainer?.parent?.removeChild(actor.reflectionContainer);
    }
    this._clearReflectionPlaneContainers();

    for (const plane of this.planes) {
      if (!plane.data.reflection?.enabled) continue;
      const container = new PIXI.Container();
      const maskGfx = new PIXI.Graphics();
      const poly = (Array.isArray(plane.data.walkablePolygon) && plane.data.walkablePolygon.length >= 3)
        ? plane.data.walkablePolygon
        : (plane.unbounded ? plane.getVisibleGroundPolygon(sceneRect, plane.horizonMarginPx) : plane.corners);

      if (poly.length >= 3) {
        maskGfx.beginFill(0xffffff, 1);
        maskGfx.moveTo(poly[0].x, poly[0].y);
        for (let i = 1; i < poly.length; i++) maskGfx.lineTo(poly[i].x, poly[i].y);
        maskGfx.closePath();
        maskGfx.endFill();
      }

      container.mask = maskGfx;
      this.reflectionsLayer.addChild(maskGfx, container);
      this.reflectionPlaneContainers.set(plane.id, { container, maskGfx });
    }
  }

  _clearOcclusionMasks() {
    for (const entry of this.maskEntries.values()) {
      entry.container.parent?.removeChild(entry.container);
      entry.container.destroy({ children: true });
      if (entry.alphaMaskTex) entry.alphaMaskTex.destroy(true);
    }
    this.maskEntries.clear();
  }

  async _syncOcclusionMasks(force = false) {
    if (!this.depthLayer) return;
    const masks = this.config?.occlusionMasks ?? [];
    if (!masks.length && !this.maskEntries.size) return;

    const sig = JSON.stringify(masks);
    if (!force && sig === this._lastMaskSig) return;
    this._lastMaskSig = sig;

    this._clearOcclusionMasks();
    for (const mask of masks) {
      if (!mask.enabled) continue;
      if (mask.mode === "cutout" && mask.imageSrc) await this._buildPngCutoutMask(mask);
      else if (mask.mode === "polygon" && mask.polygon?.length >= 3) this._buildPolygonBackgroundMask(mask);
    }
    this._syncOcclusionDepthKeys();
  }

  _buildPolygonBackgroundMask(mask) {
    const bgSprite = getSceneBackgroundSprite();
    if (!bgSprite?.texture) return;

    const container = new PIXI.Container();
    container.eventMode = "none";

    // match PrimarySpriteMesh dims + mirror flags pixel-for-pixel
    const cropSprite = new PIXI.Sprite(bgSprite.texture);
    cropSprite.position.set(bgSprite.x, bgSprite.y);
    cropSprite.anchor.set(bgSprite.anchor?.x ?? 0.5, bgSprite.anchor?.y ?? 0.5);
    cropSprite.width = Math.abs(bgSprite.width);
    cropSprite.height = Math.abs(bgSprite.height);
    if (bgSprite.scale?.x < 0) cropSprite.scale.x *= -1;
    if (bgSprite.scale?.y < 0) cropSprite.scale.y *= -1;
    cropSprite.rotation = bgSprite.rotation || 0;
    cropSprite.alpha = Math.min(1, Math.max(0, Number(mask.opacity) ?? 1));

    const feather = Number(mask.feather) || 0;
    let alphaMaskTex = null;

    if (feather > 0.5 && typeof document !== "undefined") {
      const built = this._createFeatheredPolygonMaskSprite(mask.polygon, feather);
      if (built) {
        alphaMaskTex = built.texture;
        container.addChild(built.sprite);
        cropSprite.mask = built.sprite;
      }
    }

    if (!cropSprite.mask) {
      const maskGfx = new PIXI.Graphics();
      maskGfx.beginFill(0xffffff, 1);
      maskGfx.moveTo(mask.polygon[0].x, mask.polygon[0].y);
      for (let i = 1; i < mask.polygon.length; i++) maskGfx.lineTo(mask.polygon[i].x, mask.polygon[i].y);
      maskGfx.closePath();
      maskGfx.endFill();
      container.addChild(maskGfx);
      cropSprite.mask = maskGfx;
    }

    container.addChild(cropSprite);
    this.depthLayer.addChild(container);
    this.maskEntries.set(mask.id, { container, mask, sprite: cropSprite, alphaMaskTex });
  }

  _createFeatheredPolygonMaskSprite(polygon, featherPx) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pt of polygon) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }

    const pad = Math.ceil(featherPx * 3) + 4;
    const w = Math.max(4, Math.ceil(maxX - minX + pad * 2));
    const h = Math.max(4, Math.ceil(maxY - minY + pad * 2));
    const scale = Math.min(1, 768 / Math.max(w, h));

    const off = document.createElement("canvas");
    off.width = Math.max(4, Math.round(w * scale));
    off.height = Math.max(4, Math.round(h * scale));
    const ctx = off.getContext("2d");
    if (!ctx) return null;

    ctx.filter = `blur(${(featherPx * scale).toFixed(2)}px)`;
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.moveTo((polygon[0].x - minX + pad) * scale, (polygon[0].y - minY + pad) * scale);
    for (let i = 1; i < polygon.length; i++) {
      ctx.lineTo((polygon[i].x - minX + pad) * scale, (polygon[i].y - minY + pad) * scale);
    }
    ctx.closePath();
    ctx.fill();

    const texture = PIXI.Texture.from(off);
    const sprite = new PIXI.Sprite(texture);
    sprite.position.set(minX - pad, minY - pad);
    sprite.width = w;
    sprite.height = h;
    return { sprite, texture };
  }

  async _buildPngCutoutMask(mask) {
    const tex = await loadTextureSafe(mask.imageSrc);
    if (!tex || !this.depthLayer) return;

    const container = new PIXI.Container();
    container.eventMode = "none";

    const sprite = new PIXI.Sprite(tex);
    const b = mask.bounds ?? { x: 400, y: 300, width: tex.width || 240, height: tex.height || 240 };
    sprite.position.set(Number(b.x) || 0, Number(b.y) || 0);
    sprite.width = Math.max(16, Number(b.width) || tex.width || 240);
    sprite.height = Math.max(16, Number(b.height) || tex.height || 240);
    sprite.alpha = Math.min(1, Math.max(0, Number(mask.opacity) ?? 1));

    container.addChild(sprite);
    this.depthLayer.addChild(container);
    this.maskEntries.set(mask.id, { container, mask, sprite, alphaMaskTex: null });
  }

  _getMaskDepthAnchor(mask) {
    const dy = Number(mask.depthY) || 500;
    if (Number.isFinite(Number(mask.depthX)) && mask.depthX !== null && mask.depthX !== "") {
      return { x: Number(mask.depthX), y: dy };
    }
    if (mask.mode === "polygon" && mask.polygon?.length) {
      const avgX = mask.polygon.reduce((s, p) => s + p.x, 0) / mask.polygon.length;
      return { x: avgX, y: dy };
    }
    if (mask.mode === "cutout" && mask.bounds) {
      return { x: (Number(mask.bounds.x) || 0) + (Number(mask.bounds.width) || 0) * 0.5, y: dy };
    }
    return { x: 800, y: dy };
  }

  _getProjectiveSortDepth(x, y) {
    const primary = this.planes[0];
    if (primary?.valid) return primary.getProjectiveSortKey(x, y);
    return y;
  }

  _syncOcclusionDepthKeys() {
    for (const entry of this.maskEntries.values()) {
      const m = entry.mask;
      const anchor = this._getMaskDepthAnchor(m);
      entry.container.zIndex = computeDepthSortKey({
        canvasY: this._getProjectiveSortDepth(anchor.x, anchor.y),
        isMask: true,
        maskElevationTop: Number(m.elevationTop) || 12
      });
    }
    if (this.depthLayer) this.depthLayer.sortDirty = true;
  }

  _createRadialLightTexture() {
    if (typeof document === "undefined") return PIXI.Texture.EMPTY;
    const size = 96;
    const off = document.createElement("canvas");
    off.width = size;
    off.height = size;
    const ctx = off.getContext("2d");
    const half = size / 2;
    const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0.0, "rgba(255, 255, 255, 1.0)");
    grad.addColorStop(0.35, "rgba(255, 255, 255, 0.72)");
    grad.addColorStop(0.70, "rgba(255, 255, 255, 0.20)");
    grad.addColorStop(1.0, "rgba(255, 255, 255, 0.0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    return PIXI.Texture.from(off);
  }

  _clearPlaneLights() {
    for (const item of this.planeLightMeshes) {
      item.mesh.parent?.removeChild(item.mesh);
      item.mesh.destroy();
    }
    this.planeLightMeshes = [];
  }

  _syncPlaneLights(force = false) {
    if (!this.planeLightsLayer || !this._radialLightTexture) return;
    const lights = this.config?.planeLights ?? [];
    if (!lights.length && !this.planeLightMeshes.length) return;

    let sig = "";
    for (const l of lights) {
      sig += `${l.id}:${l.enabled}:${l.castPoolOnFloor}:${l.planeId}:${l.u},${l.v}:${l.radius}:${l.color}:${l.intensity}:${l.isDarkness}|`;
    }
    for (const p of this.planes) {
      const c = p.corners;
      sig += `${p.id}:${c[0].x},${c[0].y},${c[2].x},${c[2].y}|`;
    }
    if (!force && sig === this._lastLightSig) return;
    this._lastLightSig = sig;

    this._clearPlaneLights();

    for (let i = 0; i < lights.length; i++) {
      const light = lights[i];
      if (!light.enabled || !light.castPoolOnFloor) continue;

      const plane = this.planesById.get(light.planeId) ?? this.planes[0];
      if (!plane?.valid) continue;

      const segs = 4;
      const mesh = new PIXI.SimplePlane(this._radialLightTexture, segs, segs);
      const posBuf = mesh.geometry.getBuffer("aVertexPosition");
      const verts = posBuf.data;

      const lu = Number(light.u) ?? 0.5;
      const lv = Number(light.v) ?? 0.5;
      const r = Math.max(0.03, Number(light.radius) || 0.34);
      const rv = r * ((Number(plane.data.worldWidth) || 10) / Math.max(0.5, Number(plane.data.worldHeight) || 12));

      let idx = 0;
      for (let row = 0; row < segs; row++) {
        const vPos = lv + ((row / (segs - 1)) * 2 - 1) * rv;
        for (let col = 0; col < segs; col++) {
          const pt = plane.uvToCanvas(lu + ((col / (segs - 1)) * 2 - 1) * r, vPos);
          verts[idx] = pt.valid ? pt.x : 0;
          verts[idx + 1] = pt.valid ? pt.y : 0;
          idx += 2;
        }
      }
      posBuf.update();

      if (light.isDarkness) {
        mesh.tint = 0x050712;
        mesh.blendMode = PIXI.BLEND_MODES.NORMAL;
      } else {
        mesh.tint = rgbArrayToInt(hexToRgbArray(light.color || "#ffb454", [1, 0.72, 0.33]));
        mesh.blendMode = PIXI.BLEND_MODES.ADD;
      }

      mesh.alpha = Math.min(1, Math.max(0, (Number(light.intensity) || 0.85) * 0.65));
      this.planeLightsLayer.addChild(mesh);
      this.planeLightMeshes.push({ light, mesh, seed: i * 2.37 });
    }
  }

  _syncTokens() {
    if (!this._stageActive || !canvas?.tokens?.placeables) return;
    const activeIds = new Set();

    for (const token of canvas.tokens.placeables) {
      if (!token.id) continue;
      activeIds.add(token.id);
      if (!this.cutouts.has(token.id)) this.addToken(token);
    }

    for (const [id, actor] of this.cutouts.entries()) {
      if (!activeIds.has(id)) {
        actor.destroy();
        this.cutouts.delete(id);
      }
    }
  }

  addToken(token) {
    if (!this._stageActive || !this.depthLayer || !token?.id) return null;
    if (this.cutouts.has(token.id)) return this.cutouts.get(token.id);

    const actor = new CutoutActor(token, this);
    this.depthLayer.addChild(actor.standeeContainer);
    this.shadowsLayer.addChild(actor.shadowContainer);
    this.reflectionsLayer.addChild(actor.reflectionContainer);
    this.cutouts.set(token.id, actor);
    return actor;
  }

  removeToken(tokenId) {
    const actor = this.cutouts.get(tokenId);
    if (!actor) return;
    actor.destroy();
    this.cutouts.delete(tokenId);
  }

  getCutout(tokenId) {
    return this.cutouts.get(tokenId) ?? null;
  }

  _onTick(deltaFrames) {
    if (!this._stageActive || !this.config?.enabled) return;

    try {
      const dtSec = Math.min(0.1, (deltaFrames || 1) / 60);
      this._timeSec += dtSec;

      for (let i = 0; i < this.planeLightMeshes.length; i++) {
        const item = this.planeLightMeshes[i];
        if (!item.light.flicker || item.light.flicker === "none") continue;
        const flicker = evaluateLightFlicker(item.light.flicker, this._timeSec, item.seed);
        const baseAlpha = Math.min(1, Math.max(0, (Number(item.light.intensity) || 0.85) * (item.light.isDarkness ? 0.72 : 0.62)));
        item.mesh.alpha = baseAlpha * flicker;
      }

      const depthItems = this._depthItemsScratch;
      depthItems.length = 0;

      for (const entry of this.maskEntries.values()) {
        const anchor = this._getMaskDepthAnchor(entry.mask);
        depthItems.push({
          id: `mask:${entry.mask.id}`,
          kind: "mask",
          groundY: this._getProjectiveSortDepth(anchor.x, anchor.y),
          elevationTop: Number(entry.mask.elevationTop ?? 12),
          elevationAboveFloor: 0,
          floorElevation: 0,
          container: entry.container
        });
      }

      for (const [id, actor] of this.cutouts.entries()) {
        const token = actor.token;
        if (!token || token.destroyed) {
          actor.destroy();
          this.cutouts.delete(id);
          continue;
        }

        const cx = token.x + (token.w || 100) * 0.5;
        const cy = token.y + (token.h || 100) * 0.5;
        const planeResult = resolveTokenPlane(cx, cy, Number(token.document?.elevation) || 0, this.planes, actor.lastPlaneId);

        if (planeResult?.plane.data.reflection?.enabled) {
          const reflTarget = this.reflectionPlaneContainers.get(planeResult.planeId)?.container ?? this.reflectionsLayer;
          if (actor.reflectionContainer.parent !== reflTarget) reflTarget.addChild(actor.reflectionContainer);
        }

        actor.update(dtSec, this._timeSec, this.config, planeResult);

        if (planeResult && actor.standeeContainer.visible) {
          depthItems.push({
            id: `token:${id}`,
            kind: "token",
            groundY: this._getProjectiveSortDepth(cx, cy),
            elevationTop: 0,
            elevationAboveFloor: planeResult.elevationAboveFloor,
            floorElevation: planeResult.floorElevation,
            container: actor.standeeContainer
          });
        }
      }

      // live ghost standee while dragging tokens or ctrl+scrolling elevation
      const previews = canvas?.tokens?.preview?.children;
      if (previews?.length) {
        const seen = new Set();
        for (const pTok of previews) {
          if (!pTok || pTok.destroyed) continue;
          const pKey = pTok.id || pTok._original?.id || "preview";
          seen.add(pKey);
          let pActor = this._previewCutouts.get(pKey);
          if (!pActor) {
            pActor = new CutoutActor(pTok, this);
            pActor.fadeAlpha = 0.68;
            this.depthLayer.addChild(pActor.standeeContainer);
            this.shadowsLayer.addChild(pActor.shadowContainer);
            this.reflectionsLayer.addChild(pActor.reflectionContainer);
            this._previewCutouts.set(pKey, pActor);
          }
          const cx = pTok.x + (pTok.w || 100) * 0.5;
          const cy = pTok.y + (pTok.h || 100) * 0.5;
          const pRes = resolveTokenPlane(cx, cy, Number(pTok.document?.elevation) || 0, this.planes, pActor.lastPlaneId);
          pActor.update(dtSec, this._timeSec, this.config, pRes);
          pActor.standeeContainer.alpha = 0.72;
          if (pRes && pActor.standeeContainer.visible) {
            depthItems.push({
              id: `preview:${pKey}`,
              kind: "token",
              groundY: this._getProjectiveSortDepth(cx, cy),
              elevationTop: 0,
              elevationAboveFloor: pRes.elevationAboveFloor,
              floorElevation: pRes.floorElevation,
              container: pActor.standeeContainer
            });
          }
        }
        for (const [pKey, pActor] of this._previewCutouts.entries()) {
          if (!seen.has(pKey)) {
            pActor.destroy();
            this._previewCutouts.delete(pKey);
          }
        }
      } else if (this._previewCutouts.size > 0) {
        for (const pActor of this._previewCutouts.values()) pActor.destroy();
        this._previewCutouts.clear();
      }

      if (this.depthLayer && depthItems.length > 0) {
        const zMap = assignExactDepthOrder(depthItems);
        let changed = false;
        for (let i = 0; i < depthItems.length; i++) {
          const item = depthItems[i];
          const z = zMap.get(item.id);
          if (z !== undefined && item.container.zIndex !== z) {
            item.container.zIndex = z;
            changed = true;
          }
        }
        if (changed) this.depthLayer.sortDirty = true;
      }

      this.tacticalProjector?.tick();
      this._errorCount = 0;
    } catch (err) {
      // circuit breaker: 5 strikes and we bail before freezing the canvas
      if (++this._errorCount <= 3) console.error("[stagecraft-25d] tick ate shit:", err);
      if (this._errorCount >= 5) {
        console.error("[stagecraft-25d] nuking stage so foundry stays alive");
        this._deactivateStage();
      }
    }
  }
}
