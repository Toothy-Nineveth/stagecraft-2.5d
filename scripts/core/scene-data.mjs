import {
  MODULE_ID,
  FLAG_SCENE_CONFIG,
  FLAG_TACTICAL_MARKERS,
  REFLECTION_TYPES,
  FLICKER_TYPES
} from "./constants.mjs";
import { deepCloneSafe, mergeObjectSafe, randomIdSafe, getSceneRect } from "./foundry-compat.mjs";

export function computeMapRatioGridSize(rect = null, maxAxis = 16) {
  const w = Math.max(1, Number(rect?.width) || 1600);
  const h = Math.max(1, Number(rect?.height) || 900);
  const ratio = w / h;
  if (ratio >= 1) {
    const worldWidth = Math.max(4, Math.min(40, Math.round(maxAxis)));
    const worldHeight = Math.max(4, Math.min(40, Math.round(worldWidth / ratio)));
    return { worldWidth, worldHeight };
  }
  const worldHeight = Math.max(4, Math.min(40, Math.round(maxAxis)));
  const worldWidth = Math.max(4, Math.min(40, Math.round(worldHeight * ratio)));
  return { worldWidth, worldHeight };
}

export function createDefaultPlane(rect = null, overrides = {}) {
  const r = rect ?? { x: 0, y: 0, width: 1600, height: 900 };
  const ratioGrid = computeMapRatioGridSize(r, 16);
  const corners = [
    { x: Math.round(r.x + r.width * 0.36), y: Math.round(r.y + r.height * 0.56) },
    { x: Math.round(r.x + r.width * 0.64), y: Math.round(r.y + r.height * 0.56) },
    { x: Math.round(r.x + r.width * 0.78), y: Math.round(r.y + r.height * 0.88) },
    { x: Math.round(r.x + r.width * 0.22), y: Math.round(r.y + r.height * 0.88) }
  ];

  return mergeObjectSafe(
    {
      id: `plane-${randomIdSafe(8)}`,
      name: "Main Floor",
      enabled: true,
      color: "#38bdf8",
      corners,
      worldWidth: Math.max(4, Math.round(ratioGrid.worldWidth * 0.5)),
      worldHeight: Math.max(4, Math.round(ratioGrid.worldHeight * 0.65)),
      unbounded: true,
      horizonMarginPx: 28,
      walkablePolygon: [],
      baseElevation: 0,
      slopeEndElevation: 0,
      slopeAxis: "v",
      autoSnapElevation: true,
      referenceScale: 1.0,
      depthCurve: 1.0,
      perspectiveDeform: 1.0,
      minScale: 0.14,
      maxScale: 3.5,
      pixelsPerElevation: 16,
      extrapolateOutside: true,
      links: [],
      reflection: {
        enabled: false,
        type: REFLECTION_TYPES.WATER,
        opacity: 0.46,
        blur: 1.4,
        rippleSpeed: 1.25,
        rippleStrength: 1.0,
        tint: "#c5dff8"
      }
    },
    overrides,
    { inplace: false }
  );
}

export function createDefaultOcclusionMask(overrides = {}) {
  return mergeObjectSafe(
    {
      id: `mask-${randomIdSafe(8)}`,
      name: "Mask",
      enabled: true,
      mode: "polygon",
      planeId: "",
      depthX: null,
      depthY: 600,
      depthV: 0.6,
      elevationTop: 12,
      polygon: [],
      imageSrc: "",
      bounds: { x: 400, y: 300, width: 240, height: 240 },
      feather: 1.5,
      opacity: 1.0
    },
    overrides,
    { inplace: false }
  );
}

export function createDefaultPlaneLight(overrides = {}) {
  return mergeObjectSafe(
    {
      id: `plight-${randomIdSafe(8)}`,
      name: "Light",
      enabled: true,
      planeId: "",
      u: 0.5,
      v: 0.55,
      height: 10,
      radius: 0.34,
      color: "#ffb454",
      intensity: 0.85,
      falloff: 1.8,
      flicker: FLICKER_TYPES.NONE,
      castPoolOnFloor: true,
      affectTokens: true,
      isDarkness: false
    },
    overrides,
    { inplace: false }
  );
}

export function createDefaultTacticalMarker(overrides = {}) {
  return mergeObjectSafe(
    {
      id: `marker-${randomIdSafe(8)}`,
      name: "Marker",
      planeId: "",
      shape: "circle",
      u: 0.5,
      v: 0.5,
      radiusSquares: 2,
      widthSquares: 1,
      angleDeg: 0,
      coneAngleDeg: 53.13,
      color: "#f97316",
      fillAlpha: 0.28,
      lineAlpha: 0.9,
      showLabel: true
    },
    overrides,
    { inplace: false }
  );
}

export function createDefaultSceneConfig(rect = null) {
  return {
    version: 1,
    enabled: false,
    planes: [createDefaultPlane(rect, { id: "plane-main", name: "Main Floor" })],
    occlusionMasks: [],
    atmosphere: {
      enabled: true,
      autoSampleHorizon: true,
      horizonColor: "#9eb4c8",
      hazeStrength: 0.34,
      hazeStartDepth: 0.22,
      dofEnabled: true,
      focalDepth: 0.62,
      farBlurMax: 3.0,
      nearBlurMax: 2.0
    },
    sun: {
      enabled: true,
      azimuth: 135,
      altitude: 42,
      opacity: 0.5,
      softness: 2.8,
      color: "#090d1a"
    },
    ambientSampling: {
      enabled: true,
      photoSampleStrength: 0.45,
      foundryLightStrength: 0.55,
      sampleRadius: 18
    },
    planeLights: [],
    cutoutDefaults: {
      paperBorderEnabled: true,
      paperBorderWidth: 3.0,
      paperBorderColor: "#f7f3e8",
      boilEnabled: false,
      boilIntensity: 1.6,
      boilFps: 8,
      cardFlipEnabled: true,
      cardFlipDurationMs: 260,
      hopOnMoveEnabled: true,
      hopHeight: 16,
      wobbleOnDamageEnabled: true,
      wobbleOnSelectEnabled: true,
      fadeDurationMs: 420
    },
    tacticalOverlay: {
      showGridOnPlane: false,
      hideFlatGrid: true,
      gridOpacity: 0.24,
      gridColor: "#ffffff",
      projectRulerOnPlane: true,
      projectTemplatesOnPlane: true
    },
    navigation: {
      perspectiveKeys: true,
      clampToPlane: true,
      snapToPerspectiveGrid: false,
      moveSpeedX: 0.6,
      moveSpeedY: 0.5
    }
  };
}

export function createDefaultTokenFlags() {
  return {
    standeeImage: "",
    backImage: "",
    defaultFacing: "right",
    scaleMultiplier: 1.0,
    footOffsetY: 0.96,
    paperBorder: "inherit",
    paperBorderColor: "",
    boilLines: "inherit",
    boilIntensity: null,
    floatEnabled: false,
    floatAmplitude: 10,
    floatSpeed: 1.4,
    fadeAnimation: "auto",
    idlePreset: "",
    movePreset: "",
    damagePreset: "",
    selectPreset: "",
    castShadow: true,
    castReflection: true,
    forceProne: false
  };
}

export function getSceneConfig(scene = globalThis.canvas?.scene) {
  const rect = getSceneRect();
  const defaults = createDefaultSceneConfig(rect);
  if (!scene) return defaults;

  const saved = scene.getFlag?.(MODULE_ID, FLAG_SCENE_CONFIG);
  if (!saved || typeof saved !== "object") return defaults;

  const merged = mergeObjectSafe(defaults, deepCloneSafe(saved), { inplace: false });

  merged.planes = Array.isArray(merged.planes) && merged.planes.length > 0
    ? merged.planes.map((p) => createDefaultPlane(rect, p))
    : [createDefaultPlane(rect, { id: "plane-main", name: "Main Floor" })];

  merged.occlusionMasks = Array.isArray(saved.occlusionMasks)
    ? saved.occlusionMasks.map((m) => createDefaultOcclusionMask(m))
    : [];

  merged.planeLights = Array.isArray(saved.planeLights)
    ? saved.planeLights.map((l) => createDefaultPlaneLight(l))
    : [];

  return merged;
}

export async function saveSceneConfig(config, scene = globalThis.canvas?.scene) {
  if (!scene || !globalThis.game?.user?.isGM) return null;
  return scene.setFlag(MODULE_ID, FLAG_SCENE_CONFIG, deepCloneSafe(config));
}

export function getTacticalMarkers(scene = globalThis.canvas?.scene) {
  const raw = scene?.getFlag?.(MODULE_ID, FLAG_TACTICAL_MARKERS);
  return Array.isArray(raw) ? raw.map((m) => createDefaultTacticalMarker(m)) : [];
}

export async function saveTacticalMarkers(markers, scene = globalThis.canvas?.scene) {
  if (!scene) return null;
  return scene.setFlag(MODULE_ID, FLAG_TACTICAL_MARKERS, deepCloneSafe(markers));
}

export function getTokenFlags(tokenOrDoc) {
  const defaults = createDefaultTokenFlags();
  const doc = tokenOrDoc?.document ?? tokenOrDoc;
  const protoFlags = doc?.actor?.prototypeToken?.flags?.[MODULE_ID];
  const tokenFlags = doc?.flags?.[MODULE_ID];
  if (!protoFlags && !tokenFlags) return defaults;
  return mergeObjectSafe(
    protoFlags ? mergeObjectSafe(defaults, protoFlags, { inplace: false }) : defaults,
    tokenFlags ?? {},
    { inplace: false }
  );
}
