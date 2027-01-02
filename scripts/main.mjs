import { EDITOR_MODES, MODULE_ID } from "./core/constants.mjs";
import { getSceneConfig, getTokenFlags, saveSceneConfig } from "./core/scene-data.mjs";
import { loadTemplatesSafe } from "./core/foundry-compat.mjs";
import { resolveTokenPlane } from "./math/plane-solver.mjs";
import {
  encodePresetShareCode,
  generateRandomPresets,
  getAnimationPresetById,
  getAnimationPresets,
  installPresetFromCode,
  upsertAnimationPresets
} from "./rendering/animation-presets.mjs";
import { StageRenderer } from "./rendering/stage-renderer.mjs";
import { TacticalProjector } from "./rendering/tactical-projector.mjs";
import { StageCanvasEditor } from "./tools/canvas-editor.mjs";
import { StageDragDropHandler } from "./tools/drag-drop.mjs";
import { MarkerInteractionController } from "./tools/marker-controller.mjs";
import {
  PlaneNavigationController,
  computeDirectionalAnimationSpeed,
  snapCanvasPointToPlane
} from "./tools/plane-navigation.mjs";
import { registerTokenConfigHooks } from "./ui/token-config.mjs";
import { registerSceneControlButtons } from "./ui/scene-controls.mjs";
import { StagecraftStudioApp } from "./ui/studio-app.mjs";
import { StagecraftMinimapApp } from "./ui/minimap-app.mjs";
import { StagecraftPresetDesignerApp, registerModuleSettings } from "./ui/preset-designer-app.mjs";

function extractActorHP(source) {
  const sys = source?.system ?? source;
  const vals = [sys?.attributes?.hp?.value, sys?.hp?.value, sys?.health?.value, sys?.wounds?.value, sys?.derivedStats?.hp?.value];
  for (const v of vals) if (typeof v === "number" && !Number.isNaN(v)) return v;
  return null;
}

class StagecraftController {
  constructor() {
    this.stageRenderer = new StageRenderer();
    this.tacticalProjector = new TacticalProjector();
    this.canvasEditor = new StageCanvasEditor(this);
    this.dragDrop = new StageDragDropHandler(this);
    this.planeNav = new PlaneNavigationController(this);
    this.markerController = new MarkerInteractionController(this);

    this.stageRenderer.tacticalProjector = this.tacticalProjector;
    this.stageRenderer.canvasEditor = this.canvasEditor;
    this.tacticalProjector.markerController = this.markerController;

    this.studioApp = null;
    this.minimapApp = null;
    this.presetDesignerApp = null;
    this._actorHpCache = new Map();
  }

  openPresetDesigner() {
    if (!this.presetDesignerApp) this.presetDesignerApp = new StagecraftPresetDesignerApp();
    this.presetDesignerApp.render({ force: true });
  }

  playAnimationPreset(tokenOrId, presetOrId) {
    const id = typeof tokenOrId === "string" ? tokenOrId : tokenOrId?.id;
    return Boolean(this.stageRenderer.getCutout(id)?.playAnimationPreset(presetOrId));
  }

  openStudio() {
    if (!canvas?.scene) return ui?.notifications?.warn("Open a scene first.");
    if (!this.studioApp) this.studioApp = new StagecraftStudioApp(this);
    this.studioApp.render({ force: true });
  }

  toggleStudio() {
    if (this.studioApp?.rendered) this.studioApp.close();
    else this.openStudio();
  }

  openMinimap() {
    if (!canvas?.scene) return ui?.notifications?.warn("Open a scene first.");
    if (!this.minimapApp) this.minimapApp = new StagecraftMinimapApp(this);
    this.minimapApp.render({ force: true });
  }

  toggleMinimap() {
    if (this.minimapApp?.rendered) this.minimapApp.close();
    else this.openMinimap();
  }

  setEditorMode(mode, targetId = null) {
    this.canvasEditor.setMode(mode, targetId);
  }

  onEditorModeChanged() {
    if (this.studioApp?.rendered) this.studioApp.render();
    ui?.controls?.render?.();
  }

  triggerHitWobble(tokenOrId, intensity = 1.0) {
    const id = typeof tokenOrId === "string" ? tokenOrId : tokenOrId?.id;
    this.stageRenderer.getCutout(id)?.triggerWobble({
      strength: 0.30 * intensity,
      flash: 0.85 * Math.min(1.2, intensity),
      squash: 0.16 * intensity
    });
  }

  triggerFade(tokenOrId, targetAlpha = 1.0) {
    const id = typeof tokenOrId === "string" ? tokenOrId : tokenOrId?.id;
    this.stageRenderer.getCutout(id)?.triggerFade(targetAlpha);
  }
}

const controller = new StagecraftController();

Hooks.once("init", async () => {
  registerModuleSettings(controller);

  await loadTemplatesSafe([
    `modules/${MODULE_ID}/templates/studio.hbs`,
    `modules/${MODULE_ID}/templates/minimap.hbs`,
    `modules/${MODULE_ID}/templates/preset-designer.hbs`
  ]);

  registerTokenConfigHooks();
  registerSceneControlButtons(controller);

  // Expose a frozen facade only; internal engine instances stay enclosed in module scope.
  const mod = game.modules.get(MODULE_ID);
  if (mod) {
    mod.api = Object.freeze({
      openStudio: () => controller.openStudio(),
      openMinimap: () => controller.openMinimap(),
      openPresetDesigner: () => controller.openPresetDesigner(),
      setEditorMode: (mode, id) => controller.setEditorMode(mode, id),
      getSceneConfig: (scene) => getSceneConfig(scene ?? canvas?.scene),
      saveSceneConfig: (cfg, scene) => saveSceneConfig(cfg, scene ?? canvas?.scene),
      triggerHitWobble: (token, intensity = 1.0) => controller.triggerHitWobble(token, intensity),
      triggerFade: (token, alpha = 1.0) => controller.triggerFade(token, alpha),
      setTokenDepth: (token, opts) => controller.planeNav.setTokenDepth(token, opts),
      projectPointToUV: (x, y, elev = 0) => {
        const res = resolveTokenPlane(x, y, elev, controller.stageRenderer.planes);
        return res ? { planeId: res.planeId, u: res.u, v: res.v, scale: res.scale, depth: res.depth } : null;
      },
      listAnimationPresets: () => getAnimationPresets(),
      registerAnimationPreset: (preset) => upsertAnimationPresets(preset),
      installPresetCode: (code) => installPresetFromCode(code),
      exportPresetCode: (presetId, opts) => {
        const p = getAnimationPresetById(presetId);
        return p ? encodePresetShareCode(p, opts) : null;
      },
      generateRandomPresetCodes: (count = 5) => generateRandomPresets(count).map((g) => ({ name: g.preset.name, trigger: g.preset.trigger, code: g.code })),
      playAnimationPreset: (token, presetId) => controller.playAnimationPreset(token, presetId),
      debug: () => {
        const s = controller.stageRenderer;
        const rows = [...s.cutouts.values()].map((c) => ({
          id: c.token.id,
          name: c.token.name,
          tex: `${c.sprite.texture?.width}x${c.sprite.texture?.height}`,
          vis: c.standeeContainer.visible && c.sprite.visible,
          pos: `${Math.round(c.sprite.x)},${Math.round(c.sprite.y)}`,
          scale: `${c.sprite.scale.x.toFixed(2)},${c.sprite.scale.y.toFixed(2)}`,
          alpha: Number(c.fadeAlpha.toFixed(2)),
          filters: (c.sprite.filters ?? []).length,
          filterFailed: c._cutoutFilterFailed
        }));
        console.table(rows);
        return { active: s._stageActive, planes: s.planes.length, cutouts: rows };
      }
    });
  }
});

Hooks.on("canvasReady", async () => {
  try {
    await controller.stageRenderer.mount();
    controller.dragDrop.attach();
    controller.planeNav.attach();
    controller.markerController.attach();
    if (controller.studioApp?.rendered) controller.studioApp.render();
    if (controller.minimapApp?.rendered) controller.minimapApp.render();
  } catch (err) {
    console.error(`[${MODULE_ID}] canvasReady failed:`, err);
  }
});

Hooks.on("canvasTearDown", () => {
  try {
    controller.canvasEditor.setMode(EDITOR_MODES.NONE, null, { silent: true });
    controller.dragDrop.detach();
    controller.planeNav.detach();
    controller.markerController.detach();
    controller.stageRenderer.unmount();
  } catch (err) {
    console.error(`[${MODULE_ID}] canvasTearDown failed:`, err);
  }
});

Hooks.on("updateScene", async (scene, changes) => {
  if (scene.id !== canvas?.scene?.id) return;
  try {
    if (changes?.background?.src !== undefined) {
      await controller.stageRenderer.ambientSampler.loadSceneBackground(scene);
    }
    await controller.stageRenderer.reloadConfig();
    if (controller.studioApp?.rendered) controller.studioApp.render();
    if (controller.minimapApp?.rendered) controller.minimapApp.render();
    ui?.controls?.render?.();
  } catch (err) {
    console.error(`[${MODULE_ID}] updateScene failed:`, err);
  }
});

Hooks.on("createToken", (tokenDoc) => {
  if (tokenDoc.parent?.id !== canvas?.scene?.id) return;
  const placeable = tokenDoc.object ?? canvas?.tokens?.get(tokenDoc.id);
  if (placeable) controller.stageRenderer.addToken(placeable);
});

Hooks.on("deleteToken", (tokenDoc) => {
  if (tokenDoc.parent?.id !== canvas?.scene?.id) return;
  controller.stageRenderer.removeToken(tokenDoc.id);
});

Hooks.on("preUpdateToken", (tokenDoc, changes, options) => {
  if (tokenDoc.parent?.id !== canvas?.scene?.id) return;
  if (changes.x === undefined && changes.y === undefined) return;
  const stage = controller.stageRenderer;
  if (!stage._stageActive || !stage.config?.enabled) return;

  const nav = stage.config.navigation ?? {};
  const placeable = tokenDoc.object ?? canvas?.tokens?.get(tokenDoc.id);
  const w = placeable?.w || canvas?.grid?.size || 100;
  const h = placeable?.h || canvas?.grid?.size || 100;
  const cutout = stage.getCutout(tokenDoc.id);

  if (!options?.stagecraftNav && (nav.clampToPlane || nav.snapToPerspectiveGrid)) {
    const cx = (changes.x ?? tokenDoc.x) + w * 0.5;
    const cy = (changes.y ?? tokenDoc.y) + h * 0.5;
    const snapped = snapCanvasPointToPlane({
      canvasX: cx,
      canvasY: cy,
      elevation: changes.elevation ?? tokenDoc.elevation ?? 0,
      compiledPlanes: stage.planes,
      preferredPlaneId: cutout?.lastPlaneId,
      snapGrid: Boolean(nav.snapToPerspectiveGrid),
      clampHorizon: nav.clampToPlane !== false
    });

    if (snapped) {
      changes.x = Math.round(snapped.x - w * 0.5);
      changes.y = Math.round(snapped.y - h * 0.5);
    }
  }

  if (options && options.animate !== false && !options.animation?.movementSpeed) {
    const dx = (changes.x ?? tokenDoc.x) - tokenDoc.x;
    const dy = (changes.y ?? tokenDoc.y) - tokenDoc.y;
    if (Math.hypot(dx, dy) > 1) {
      const plane = stage.planesById.get(cutout?.lastPlaneId) ?? stage.planes[0] ?? null;
      const baseSpeed = Number(globalThis.CONFIG?.Token?.movement?.defaultSpeed) || 6;
      const movementSpeed = computeDirectionalAnimationSpeed({
        dx,
        dy,
        plane,
        moveSpeedX: nav.moveSpeedX ?? 1.0,
        moveSpeedY: nav.moveSpeedY ?? 1.0,
        baseSpeed
      });
      options.animation = { ...(options.animation ?? {}), movementSpeed };
    }
  }
});

Hooks.on("updateToken", async (tokenDoc, changes, _opts, userId) => {
  if (tokenDoc.parent?.id !== canvas?.scene?.id) return;
  const placeable = tokenDoc.object ?? canvas?.tokens?.get(tokenDoc.id);
  let cutout = controller.stageRenderer.getCutout(tokenDoc.id);
  if (!cutout && placeable) cutout = controller.stageRenderer.addToken(placeable);
  if (!cutout) return;

  if (changes?.flags?.[MODULE_ID] || changes?.texture) {
    cutout.invalidateFlags();
    await cutout.refreshTextures();
  }

  if (
    (changes.x !== undefined || changes.y !== undefined || changes.elevation !== undefined)
    && placeable?.controlled
    && controller.studioApp?.rendered
  ) {
    controller.studioApp.syncSelectedTokenReadout();
  }

  if (
    userId === game?.user?.id
    && (changes.x !== undefined || changes.y !== undefined)
    && changes.elevation === undefined
    && controller.stageRenderer.config?.enabled
  ) {
    const cx = (changes.x ?? tokenDoc.x) + (placeable?.w || canvas?.grid?.size || 100) * 0.5;
    const cy = (changes.y ?? tokenDoc.y) + (placeable?.h || canvas?.grid?.size || 100) * 0.5;
    const match = resolveTokenPlane(cx, cy, tokenDoc.elevation, controller.stageRenderer.planes, cutout.lastPlaneId);
    if (match?.inside && match.plane.data.autoSnapElevation) {
      const isSloped = Math.abs((match.plane.data.slopeEndElevation ?? 0) - (match.plane.data.baseElevation ?? 0)) > 0.01;
      if (isSloped || (cutout.lastPlaneId && cutout.lastPlaneId !== match.planeId)) {
        const snapped = Math.round(match.floorElevation * 10) / 10;
        if (Math.abs(snapped - (Number(tokenDoc.elevation) || 0)) >= 0.2) {
          await tokenDoc.update({ elevation: snapped });
        }
      }
    }
  }
});

Hooks.on("moveToken", (tokenDoc, movement) => {
  if (tokenDoc.parent?.id !== canvas?.scene?.id) return;
  const cutout = controller.stageRenderer.getCutout(tokenDoc.id);
  if (!cutout) return;

  const orig = movement?.origin ?? movement?.passed?.waypoints?.[0];
  const dest = movement?.destination ?? movement?.passed?.waypoints?.at?.(-1);
  if (!orig || !dest) return;

  const dx = (dest.x ?? 0) - (orig.x ?? 0);
  const dy = (dest.y ?? 0) - (orig.y ?? 0);
  const plane = controller.stageRenderer.planesById.get(cutout.lastPlaneId) ?? controller.stageRenderer.planes[0];
  let dv = 0;
  if (plane?.valid) {
    const uv1 = plane.canvasToUV(orig.x, orig.y);
    const uv2 = plane.canvasToUV(dest.x, dest.y);
    if (uv1.valid && uv2.valid) dv = uv2.v - uv1.v;
  }
  cutout.notifyMovement(dx, dy, dv);
});

Hooks.on("controlToken", (token, controlled) => {
  if (controller.studioApp?.rendered) controller.studioApp.render();
  if (!controlled || !controller.stageRenderer.config?.enabled) return;
  const flags = getTokenFlags(token);
  if (flags.selectPreset) controller.playAnimationPreset(token.id, flags.selectPreset);
  if (controller.stageRenderer.config.cutoutDefaults?.wobbleOnSelectEnabled === false) return;
  controller.stageRenderer.getCutout(token.id)?.triggerWobble({ strength: 0.14, flash: 0, squash: 0.06 });
});

Hooks.on("preUpdateActor", (actor) => {
  const prevHp = extractActorHP(actor);
  if (prevHp !== null) controller._actorHpCache.set(actor.id, prevHp);
});

Hooks.on("updateActor", (actor, changes) => {
  if (!controller.stageRenderer.config?.enabled) return;

  const activeTokens = actor.getActiveTokens?.(true, true) ?? [];
  if (changes?.prototypeToken?.flags?.[MODULE_ID]) {
    for (const tokDoc of activeTokens) {
      const cutout = controller.stageRenderer.getCutout(tokDoc.id);
      if (cutout) {
        cutout.invalidateFlags();
        cutout.refreshTextures();
      }
    }
  }

  if (controller.stageRenderer.config.cutoutDefaults?.wobbleOnDamageEnabled === false) return;

  const prevHp = controller._actorHpCache.get(actor.id);
  const newHp = extractActorHP(actor);
  controller._actorHpCache.delete(actor.id);

  if (prevHp !== null && newHp !== null && newHp < prevHp) {
    for (const tokDoc of activeTokens) {
      const flags = getTokenFlags(tokDoc);
      if (flags.damagePreset) controller.playAnimationPreset(tokDoc.id, flags.damagePreset);
      controller.triggerHitWobble(tokDoc.id, 1.0);
    }
  }
});

for (const hookName of ["createMeasuredTemplate", "updateMeasuredTemplate", "deleteMeasuredTemplate", "refreshMeasuredTemplate"]) {
  Hooks.on(hookName, () => controller.tacticalProjector.refresh());
}

Hooks.on("lightingRefresh", () => controller.tacticalProjector.refresh());

Hooks.on("dropCanvasData", (_canvas, data) => {
  if (!game?.user?.isGM) return;
  if (data?.type === "StagecraftImage" && data.src) {
    controller.dragDrop.handleImageAction(data.src, data.name || "Dropped Image", { x: data.x ?? 500, y: data.y ?? 500 });
    return false;
  }
});
