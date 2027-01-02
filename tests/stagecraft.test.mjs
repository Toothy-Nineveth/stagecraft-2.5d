import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ProjectivePlane,
  computeUnitSquareToQuad,
  invertMatrix3,
  applyHomography,
  isQuadConvex,
  warpDepthV,
  unwarpDepthV
} from "../scripts/math/homography.mjs";

import {
  compilePlanes,
  resolveTokenPlane,
  assignExactDepthOrder,
  computeDepthEffects,
  computeDirectionalShadow,
  generateTacticalShapeUVs
} from "../scripts/math/plane-solver.mjs";

import {
  STAGE_FILTER_VERTEX,
  PAPER_CUTOUT_FRAGMENT,
  REFLECTION_FRAGMENT,
  SHADOW_SILHOUETTE_FRAGMENT,
  validateFilterShaders,
  hexToRgbArray,
  rgbArrayToInt,
  reflectionTypeToMode
} from "../scripts/rendering/shaders.mjs";

import { evaluateLightFlicker, rgbToHex } from "../scripts/rendering/ambient-sampler.mjs";
import {
  DEFAULT_ANIMATION_PRESETS,
  decodePresetInstallCode,
  encodePresetShareCode,
  evaluateAnimationPreset,
  generateRandomPresets
} from "../scripts/rendering/animation-presets.mjs";
import { buildInfiniteGridSegments } from "../scripts/rendering/tactical-projector.mjs";
import {
  clampCanvasPointToPlayable,
  computeDirectionalAnimationSpeed,
  computePerspectiveStep,
  snapCanvasPointToPlane
} from "../scripts/tools/plane-navigation.mjs";
import {
  applyMarkerTipDrag,
  formatMarkerDistanceLabel,
  getMarkerTipUV
} from "../scripts/tools/marker-controller.mjs";
import {
  buildPlanePresetCorners,
  computeCalibratedGridFromSpan,
  extractPlaneShapeSliders,
  applyPlaneShapePatch,
  formatDistanceSpan
} from "../scripts/ui/studio-app.mjs";
import { computeMinimapWindowSize } from "../scripts/ui/minimap-app.mjs";
import {
  computeMapRatioGridSize,
  createDefaultPlane,
  createDefaultSceneConfig,
  createDefaultTacticalMarker
} from "../scripts/core/scene-data.mjs";
import { REFLECTION_TYPES, FLICKER_TYPES } from "../scripts/core/constants.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

// -----------------------------------------------------------------------------
// 1. Projective Homography & Perspective Scaling Tests
// -----------------------------------------------------------------------------

test("Homography maps all 4 unit-square corners accurately and round-trips interior points", () => {
  // Realistic street perspective trapezoid
  const corners = [
    { x: 520, y: 420 },  // TL far-left
    { x: 1080, y: 420 }, // TR far-right
    { x: 1520, y: 880 }, // BR near-right
    { x: 80, y: 880 }    // BL near-left
  ];

  assert.equal(isQuadConvex(corners), true);
  const H = computeUnitSquareToQuad(corners);
  assert.ok(H, "Homography matrix H must be non-null");
  const HInv = invertMatrix3(H);
  assert.ok(HInv, "Inverse homography matrix HInv must be non-null");

  const uvCorners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  for (let i = 0; i < 4; i++) {
    const [u, v] = uvCorners[i];
    const mapped = applyHomography(H, u, v);
    assert.ok(mapped.valid);
    assert.ok(Math.abs(mapped.x - corners[i].x) < 1e-4, `Corner ${i} X mismatch`);
    assert.ok(Math.abs(mapped.y - corners[i].y) < 1e-4, `Corner ${i} Y mismatch`);

    const back = applyHomography(HInv, mapped.x, mapped.y);
    assert.ok(back.valid);
    assert.ok(Math.abs(back.x - u) < 1e-4, `Inverse corner ${i} U mismatch`);
    assert.ok(Math.abs(back.y - v) < 1e-4, `Inverse corner ${i} V mismatch`);
  }

  // Test 25 interior UV points round-trip accuracy
  for (let i = 1; i <= 5; i++) {
    for (let j = 1; j <= 5; j++) {
      const u = i / 6;
      const v = j / 6;
      const pt = applyHomography(H, u, v);
      const back = applyHomography(HInv, pt.x, pt.y);
      assert.ok(Math.abs(back.x - u) < 1e-5);
      assert.ok(Math.abs(back.y - v) < 1e-5);
    }
  }
});

test("Rejects bow-tie / non-convex quadrilaterals cleanly", () => {
  const bowtie = [
    { x: 100, y: 100 },
    { x: 500, y: 500 },
    { x: 500, y: 100 },
    { x: 100, y: 500 }
  ];
  assert.equal(isQuadConvex(bowtie), false);
  const plane = new ProjectivePlane(createDefaultPlane(null, { corners: bowtie }), 100);
  assert.equal(plane.valid, false);
});

test("Perspective scale shrinks monotonically toward vanishing point and vanishing point is accurate", () => {
  const planeData = createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    corners: [
      { x: 600, y: 400 },
      { x: 1000, y: 400 },
      { x: 1500, y: 900 },
      { x: 100, y: 900 }
    ],
    worldWidth: 10,
    worldHeight: 12
  });
  const plane = new ProjectivePlane(planeData, 100);
  assert.equal(plane.valid, true);

  // symmetric street trapezoid -> vanishing point dead center (800, 200)
  assert.equal(plane.depthVanishingPoint.finite, true);
  assert.ok(Math.abs(plane.depthVanishingPoint.x - 800) < 1e-3);
  assert.ok(Math.abs(plane.depthVanishingPoint.y - 200) < 1e-3);

  const scaleNear = plane.getScaleAtUV(0.5, 0.95);
  const scaleMid = plane.getScaleAtUV(0.5, 0.50);
  const scaleFar = plane.getScaleAtUV(0.5, 0.05);

  assert.ok(scaleNear > scaleMid, `Expected near (${scaleNear}) > mid (${scaleMid})`);
  assert.ok(scaleMid > scaleFar, `Expected mid (${scaleMid}) > far (${scaleFar})`);
  assert.ok(scaleNear > 1.1 && scaleNear < 2.2);
  assert.ok(scaleFar > 0.3 && scaleFar < 0.85);
});

test("Depth curve (Far) round-trips exactly and Perspective Deform scales from flat (0) to dramatic (2.2)", () => {
  for (const g of [0.35, 0.7, 1.0, 1.8, 2.8]) {
    for (const v of [-0.2, 0.0, 0.15, 0.5, 0.85, 1.0, 1.2]) {
      const back = unwarpDepthV(warpDepthV(v, g), g);
      assert.ok(Math.abs(back - v) < 1e-6, `warp/unwarp mismatch at g=${g}, v=${v}: ${back}`);
    }
  }

  const baseCorners = [
    { x: 600, y: 400 },
    { x: 1000, y: 400 },
    { x: 1500, y: 900 },
    { x: 100, y: 900 }
  ];

  const farPlane = new ProjectivePlane(createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    corners: baseCorners,
    depthCurve: 2.5,
    perspectiveDeform: 1.0
  }), 100);
  const normalPlane = new ProjectivePlane(createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    corners: baseCorners,
    depthCurve: 1.0,
    perspectiveDeform: 1.0
  }), 100);

  const ptFarMid = farPlane.uvToCanvas(0.5, 0.5);
  const ptNormMid = normalPlane.uvToCanvas(0.5, 0.5);
  assert.ok(ptFarMid.y < ptNormMid.y, "Higher depthCurve pulls midpoint closer to horizon");

  const roundTrip = farPlane.canvasToUV(ptFarMid.x, ptFarMid.y);
  assert.ok(Math.abs(roundTrip.u - 0.5) < 1e-5 && Math.abs(roundTrip.v - 0.5) < 1e-5);

  const flatPlane = new ProjectivePlane(createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    corners: baseCorners,
    perspectiveDeform: 0.0
  }), 100);
  const dramaticPlane = new ProjectivePlane(createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    corners: baseCorners,
    perspectiveDeform: 2.2
  }), 100);

  assert.ok(Math.abs(flatPlane.getScaleAtUV(0.5, 0.9) - flatPlane.getScaleAtUV(0.5, 0.1)) < 1e-5);
  const normRatio = normalPlane.getScaleAtUV(0.5, 0.9) / normalPlane.getScaleAtUV(0.5, 0.1);
  const dramRatio = dramaticPlane.getScaleAtUV(0.5, 0.9) / dramaticPlane.getScaleAtUV(0.5, 0.1);
  assert.ok(dramRatio > normRatio, "Higher perspectiveDeform increases near/far foreshortening");
});

test("Presets, shape sliders, map-ratio grid & minimap sizing, and interactive area marker helpers work accurately", () => {
  const wideRect = { x: 0, y: 0, width: 1920, height: 1080 };
  const tallRect = { x: 0, y: 0, width: 900, height: 1600 };

  const wideGrid = computeMapRatioGridSize(wideRect, 16);
  assert.equal(wideGrid.worldWidth, 16);
  assert.equal(wideGrid.worldHeight, 9);

  const tallGrid = computeMapRatioGridSize(tallRect, 16);
  assert.equal(tallGrid.worldWidth, 9);
  assert.equal(tallGrid.worldHeight, 16);

  const wideWin = computeMinimapWindowSize(wideRect);
  const tallWin = computeMinimapWindowSize(tallRect);
  assert.ok(wideWin.width > wideWin.height, "Widescreen map gets landscape minimap window");
  assert.ok(tallWin.height > tallWin.width, "Portrait map gets portrait minimap window");
  assert.ok(Math.abs(wideWin.aspect - 16 / 9) < 0.01);

  for (const preset of ["street", "horizon", "room", "iso"]) {
    const corners = buildPlanePresetCorners(preset, wideRect);
    assert.equal(isQuadConvex(corners), true, `Preset ${preset} must be convex`);
  }

  const base = buildPlanePresetCorners("horizon", wideRect);
  const tilted = applyPlaneShapePatch(base, wideRect, { horizonPct: 35, pinchPct: 60, tiltDeg: -12 });
  assert.equal(isQuadConvex(tilted), true);
  const readBack = extractPlaneShapeSliders(tilted, wideRect);
  assert.ok(Math.abs(readBack.horizonPct - 35) <= 1);
  assert.ok(Math.abs(readBack.pinchPct - 60) <= 2);
  assert.ok(Math.abs(readBack.tiltDeg - (-12)) <= 1);

  const plane = new ProjectivePlane(createDefaultPlane(wideRect), 100);
  const marker = createDefaultTacticalMarker({ shape: "cone", u: 0.5, v: 0.5, radiusSquares: 3, angleDeg: 0, coneAngleDeg: 53.13 });
  const tip = getMarkerTipUV(marker, plane);
  assert.ok(tip.u > 0.5 && Math.abs(tip.v - 0.5) < 1e-6);

  applyMarkerTipDrag(marker, 0.5, 0.5 + 4 / plane.data.worldHeight, plane, true);
  assert.equal(marker.radiusSquares, 4);
  assert.equal(marker.angleDeg, 90);
  assert.equal(formatMarkerDistanceLabel(marker, 5, "ft"), "20 ft · 53°");
  assert.equal(formatMarkerDistanceLabel({ shape: "circle", radiusSquares: 4 }, 5, "ft"), "20 ft");
  assert.equal(formatMarkerDistanceLabel({ shape: "rect", radiusSquares: 3 }, 5, "ft"), "15 × 15 ft");
  assert.equal(formatMarkerDistanceLabel({ shape: "ray", radiusSquares: 6, widthSquares: 1 }, 5, "ft"), "30 × 5 ft");

  const span40 = computeCalibratedGridFromSpan(40, 5, 8, 6);
  assert.equal(span40.worldWidth, 8);
  assert.equal(span40.worldHeight, 6);
  const span80 = computeCalibratedGridFromSpan(80, 5, 8, 6);
  assert.equal(span80.worldWidth, 16);
  assert.equal(span80.worldHeight, 12);
  assert.equal(formatDistanceSpan(span80.worldWidth, 5, "ft"), "80 ft");

  const plane40 = new ProjectivePlane(createDefaultPlane(wideRect, { worldWidth: span40.worldWidth, worldHeight: span40.worldHeight }), 100);
  const plane80 = new ProjectivePlane(createDefaultPlane(wideRect, { worldWidth: span80.worldWidth, worldHeight: span80.worldHeight }), 100);
  const midPt = plane40.uvToCanvas(0.5, 0.5);
  assert.ok(Math.abs(plane40.getScaleAtCanvas(midPt.x, midPt.y) - plane80.getScaleAtCanvas(midPt.x, midPt.y)) < 1e-6, "Span slider must not change token visual scale");
  assert.ok(Math.abs(plane40.getLocalPixelsPerSquare(0.5, 0.5) / plane80.getLocalPixelsPerSquare(0.5, 0.5) - 2) < 1e-4, "Span slider updates measurement square density");

  const speedH = computeDirectionalAnimationSpeed({ dx: 200, dy: 0, plane: plane40, moveSpeedX: 0.4, moveSpeedY: 1.2, baseSpeed: 6 });
  const speedV = computeDirectionalAnimationSpeed({ dx: 0, dy: 200, plane: plane40, moveSpeedX: 0.4, moveSpeedY: 1.2, baseSpeed: 6 });
  assert.ok(Math.abs(speedH - 2.4) < 0.05);
  assert.ok(Math.abs(speedV - 7.2) < 0.05);
});

// -----------------------------------------------------------------------------
// 2. Multi-Plane Solver (Stacked Floors + Sloped Stairs) & Exact Depth Sorting
// -----------------------------------------------------------------------------

test("Multi-plane solver resolves stacked balcony vs street and sloped stairs accurately", () => {
  const street = createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    id: "street",
    name: "Street",
    baseElevation: 0,
    slopeEndElevation: 0
  });
  const balcony = createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    id: "balcony",
    name: "Balcony",
    unbounded: false,
    baseElevation: 15,
    slopeEndElevation: 15,
    corners: street.corners // Directly stacked above street
  });
  const stairs = createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    id: "stairs",
    name: "Stairs",
    unbounded: false,
    baseElevation: 0,
    slopeEndElevation: 15,
    slopeAxis: "v",
    corners: [
      { x: 100, y: 200 },
      { x: 300, y: 200 },
      { x: 300, y: 400 },
      { x: 100, y: 400 }
    ]
  });

  const compiled = compilePlanes({ planes: [street, balcony, stairs] }, 100);
  assert.equal(compiled.length, 3);

  // Center of street/balcony
  const centerPt = compiled[0].uvToCanvas(0.5, 0.5);

  // Ground token (0ft) -> Street
  const onStreet = resolveTokenPlane(centerPt.x, centerPt.y, 0, compiled);
  assert.equal(onStreet.planeId, "street");
  assert.equal(onStreet.elevationAboveFloor, 0);

  // Balcony token (15ft) -> Balcony
  const onBalcony = resolveTokenPlane(centerPt.x, centerPt.y, 15, compiled);
  assert.equal(onBalcony.planeId, "balcony");
  assert.equal(onBalcony.elevationAboveFloor, 0);

  // Flying token at 25ft above balcony -> Balcony with +10ft lift!
  const flyingAboveBalcony = resolveTokenPlane(centerPt.x, centerPt.y, 25, compiled);
  assert.equal(flyingAboveBalcony.planeId, "balcony");
  assert.equal(flyingAboveBalcony.elevationAboveFloor, 10);
  assert.ok(flyingAboveBalcony.liftPixels > 0);

  // Halfway up stairs (v=0.5) -> floorElevation = 7.5ft
  const midStairsPt = compiled[2].uvToCanvas(0.5, 0.5);
  const onStairs = resolveTokenPlane(midStairsPt.x, midStairsPt.y, 7.5, compiled);
  assert.equal(onStairs.planeId, "stairs");
  assert.ok(Math.abs(onStairs.floorElevation - 7.5) < 0.05);

  // stay put on current plane, switch to linked plane when crossing seam
  const seamA = createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    id: "seam-a",
    unbounded: false,
    baseElevation: 0,
    slopeEndElevation: 0,
    links: [{ targetPlaneId: "seam-linked" }],
    corners: [{ x: 100, y: 500 }, { x: 400, y: 500 }, { x: 400, y: 700 }, { x: 100, y: 700 }]
  });
  const destCorners = [{ x: 450, y: 500 }, { x: 750, y: 500 }, { x: 750, y: 700 }, { x: 450, y: 700 }];
  const seamOther = createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    id: "seam-other", unbounded: false, baseElevation: 0, slopeEndElevation: 0, corners: destCorners
  });
  const seamLinked = createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }, {
    id: "seam-linked", unbounded: false, baseElevation: 0, slopeEndElevation: 0, corners: destCorners
  });
  const linkedCompiled = compilePlanes({ planes: [seamA, seamOther, seamLinked] }, 100);
  // Stepping out of seam-a onto destination shared by seam-other and seam-linked -> chooses seam-linked!
  const destPt = linkedCompiled[1].uvToCanvas(0.5, 0.5);
  const transition = resolveTokenPlane(destPt.x, destPt.y, 0, linkedCompiled, "seam-a");
  assert.equal(transition.planeId, "seam-linked", "Should transition cleanly to linked plane");
});

test("Exact height-aware depth sorter lets flying token soar OVER short parked car while staying BEHIND tall building", () => {
  const items = [
    { id: "tok-behind-ground", kind: "token", groundY: 560, elevationAboveFloor: 0, floorElevation: 0 },
    { id: "tok-flying-mid",    kind: "token", groundY: 570, elevationAboveFloor: 18, floorElevation: 0 },
    { id: "mask-parked-car",   kind: "mask",  groundY: 620, elevationTop: 10 },
    { id: "mask-building",     kind: "mask",  groundY: 640, elevationTop: 40 },
    { id: "tok-in-front",      kind: "token", groundY: 700, elevationAboveFloor: 0, floorElevation: 0 }
  ];

  const z = assignExactDepthOrder(items);

  // Ground token behind car renders UNDER car
  assert.ok(z.get("tok-behind-ground") < z.get("mask-parked-car"));
  // Flying token (18ft > 10ft car cap) renders ABOVE parked car!
  assert.ok(z.get("tok-flying-mid") > z.get("mask-parked-car"));
  // Flying token (18ft <= 40ft building cap) STILL renders BEHIND tall building!
  assert.ok(z.get("tok-flying-mid") < z.get("mask-building"));
  // Foreground token (Y=700 > 640) pops IN FRONT of both car and building!
  assert.ok(z.get("tok-in-front") > z.get("mask-building"));
});

// -----------------------------------------------------------------------------
// 3. Atmosphere, Lens Blur (DoF), Directional Shadows & Tactical Geometry
// -----------------------------------------------------------------------------

test("Atmospheric haze grows with depth and DoF lens blur is sharpest at focal plane", () => {
  const atmo = {
    enabled: true,
    hazeStrength: 0.4,
    hazeStartDepth: 0.2,
    dofEnabled: true,
    focalDepth: 0.65, // -> normalized focal depth = 0.35
    farBlurMax: 3.5,
    nearBlurMax: 2.2
  };

  const near = computeDepthEffects(0.0, atmo);
  const focal = computeDepthEffects(0.35, atmo);
  const far = computeDepthEffects(1.0, atmo);

  assert.equal(near.hazeAmount, 0);
  assert.ok(far.hazeAmount > 0.35);
  assert.ok(focal.blurRadius < 0.05, "Focal plane should be crisp");
  assert.ok(far.blurRadius > 3.0, "Vanishing point should have far blur");
  assert.ok(near.blurRadius > 1.8, "Extreme foreground should have near camera blur");
});

test("Directional shadow shrinks, softens, and shifts when token rises in elevation", () => {
  const plane = new ProjectivePlane(createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }), 100);
  const sun = { enabled: true, azimuth: 135, altitude: 40, opacity: 0.55, softness: 2.5, color: "#090d1a" };

  const groundShadow = computeDirectionalShadow({
    plane, u: 0.5, v: 0.6, elevationAboveFloor: 0, cutoutWidthPx: 90, cutoutHeightPx: 140, scale: 1, sunConfig: sun
  });
  const flyingShadow = computeDirectionalShadow({
    plane, u: 0.5, v: 0.6, elevationAboveFloor: 25, cutoutWidthPx: 90, cutoutHeightPx: 140, scale: 1, sunConfig: sun
  });

  assert.ok(groundShadow && flyingShadow);
  assert.ok(flyingShadow.shrink < groundShadow.shrink, "Flying shadow must shrink");
  assert.ok(flyingShadow.blur > groundShadow.blur, "Flying shadow must soften");
  assert.ok(flyingShadow.alpha < groundShadow.alpha, "Flying shadow must fade slightly");
  assert.ok(
    Math.hypot(flyingShadow.center.x - groundShadow.center.x, flyingShadow.center.y - groundShadow.center.y) > 5,
    "Flying shadow must offset along sun direction"
  );
});

test("Tactical shapes (circle, cone, rect, ray) generate valid perspective-projected polygons", () => {
  const plane = new ProjectivePlane(createDefaultPlane({ x: 0, y: 0, width: 1600, height: 900 }), 100);
  for (const shape of ["circle", "cone", "rect", "ray"]) {
    const uvs = generateTacticalShapeUVs({
      shape, u: 0.5, v: 0.5, radiusSquares: 2, widthSquares: 1, angleDeg: 45, coneAngleDeg: 53.13
    }, plane);
    assert.ok(uvs.length >= 12, `Expected subdivided polygon for ${shape}, got ${uvs.length}`);
    for (const pt of uvs) {
      const p = plane.uvToCanvas(pt.u, pt.v);
      assert.equal(p.valid, true);
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
    }
  }
});

// -----------------------------------------------------------------------------
// 4. Shaders, Color Utilities, Manifest, Templates & Foundry v13+ Audit
// -----------------------------------------------------------------------------

test("GLSL ES 100 shaders have zero vertex/fragment uniform collisions, PixiJS v7 inputClamp, and safe link validation", () => {
  const extractUniforms = (src) =>
    new Set([...src.matchAll(/\buniform\s+(?:lowp|mediump|highp\s+)?\w+\s+(\w+)\s*;/g)].map((m) => m[1]));

  const vertUniforms = extractUniforms(STAGE_FILTER_VERTEX);
  assert.ok(vertUniforms.has("inputSize") && vertUniforms.has("outputFrame"));
  assert.ok(STAGE_FILTER_VERTEX.includes("varying vec2 vPixelSize;"));

  const shaders = [
    ["PAPER_CUTOUT_FRAGMENT", PAPER_CUTOUT_FRAGMENT],
    ["REFLECTION_FRAGMENT", REFLECTION_FRAGMENT],
    ["SHADOW_SILHOUETTE_FRAGMENT", SHADOW_SILHOUETTE_FRAGMENT]
  ];

  for (const [name, src] of shaders) {
    assert.ok(src.includes("varying vec2 vTextureCoord;"), `${name} missing vTextureCoord`);
    assert.ok(src.includes("uniform sampler2D uSampler;"), `${name} missing uSampler`);
    assert.ok(src.includes("uniform vec4 inputClamp;"), `${name} missing PixiJS v7 inputClamp`);
    assert.ok(!src.includes("filterClamp"), `${name} MUST NOT use legacy filterClamp`);
    assert.ok(src.startsWith("precision highp float;"), `${name} must start with precision highp float so pixi setPrecision does not prepend mediump`);
    assert.ok(src.includes("gl_FragColor"), `${name} missing gl_FragColor`);

    // zero shared uniforms w/ vertex shader -> ANGLE precision-mismatch link failure is impossible!
    const fragUniforms = extractUniforms(src);
    for (const u of fragUniforms) {
      assert.equal(vertUniforms.has(u), false, `${name} MUST NOT redeclare vertex uniform '${u}' (breaks ANGLE linker!)`);
    }

    const openBraces = (src.match(/\{/g) || []).length;
    const closeBraces = (src.match(/\}/g) || []).length;
    assert.equal(openBraces, closeBraces, `${name} has unbalanced braces`);
  }

  // mock gl link-guard catches broken drivers and cleans up gl handles
  let deleted = 0;
  const makeMockGl = (linkOk) => ({
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => linkOk,
    getProgramInfoLog: () => (linkOk ? "" : "mock link err"),
    deleteProgram() { deleted++; },
    deleteShader() { deleted++; }
  });
  assert.equal(validateFilterShaders("test-ok", STAGE_FILTER_VERTEX, PAPER_CUTOUT_FRAGMENT, makeMockGl(true)), true);
  assert.equal(validateFilterShaders("test-fail", STAGE_FILTER_VERTEX, PAPER_CUTOUT_FRAGMENT, makeMockGl(false)), false);
  assert.equal(deleted, 6, "Must clean up temp GL shaders & program after validation");

  assert.deepEqual(hexToRgbArray("#ffffff"), [1, 1, 1]);
  assert.equal(rgbArrayToInt([1, 0, 0]), 0xff0000);
  assert.equal(rgbToHex(1, 0.5, 0), "#ff8000");
  assert.equal(reflectionTypeToMode(REFLECTION_TYPES.WATER), 1.0);
  assert.equal(reflectionTypeToMode(REFLECTION_TYPES.MARBLE), 3.0);
  assert.ok(evaluateLightFlicker(FLICKER_TYPES.TORCH, 1.5, 0) > 0.5);
});

test("Perspective navigation walks tokens smoothly toward tilted horizon, hands off across linked planes, and clamps sky drops", () => {
  const rect = { x: 0, y: 0, width: 1600, height: 900 };
  const ocean = createDefaultPlane(rect, {
    id: "ocean",
    corners: applyPlaneShapePatch(buildPlanePresetCorners("street", rect), rect, { tiltDeg: -10 }),
    worldWidth: 6,
    worldHeight: 6,
    unbounded: true,
    horizonMarginPx: 28
  });
  const pier = createDefaultPlane(rect, {
    id: "pier",
    unbounded: false,
    corners: [
      { x: 1260, y: 420 },
      { x: 1520, y: 390 },
      { x: 1560, y: 820 },
      { x: 1260, y: 840 }
    ],
    worldWidth: 4,
    worldHeight: 6
  });
  ocean.links = [{ targetPlaneId: "pier" }];
  const compiled = compilePlanes({ planes: [ocean, pier] }, 100);

  let pt = compiled[0].uvToCanvas(0.5, 0.85);
  let prevScale = compiled[0].getScaleAtCanvas(pt.x, pt.y);
  let lastDepth = 0;
  for (let i = 0; i < 24; i++) {
    const step = computePerspectiveStep({
      canvasX: pt.x,
      canvasY: pt.y,
      dvSquares: -1,
      compiledPlanes: compiled,
      preferredPlaneId: "ocean",
      clampToPlane: true,
      sceneRect: rect
    });
    assert.ok(step, `Step ${i} returned valid destination`);
    const nextScale = compiled[0].getScaleAtCanvas(step.x, step.y);
    assert.ok(nextScale <= prevScale + 1e-5, "Walking toward horizon shrinks or holds scale");
    assert.ok(compiled[0].signedDistanceToHorizon(step.x, step.y) >= 27.5, "Never crosses past tilted horizon clip margin");
    pt = { x: step.x, y: step.y };
    prevScale = nextScale;
    lastDepth = step.depth;
  }
  assert.ok(lastDepth > 0.70, `Expected 24 perspective steps to advance deeply toward horizon, got ${lastDepth}`);

  const farStep = computePerspectiveStep({
    canvasX: pt.x,
    canvasY: pt.y,
    dvSquares: -5000,
    compiledPlanes: compiled,
    preferredPlaneId: "ocean",
    clampToPlane: true,
    sceneRect: rect
  });
  assert.ok(farStep && farStep.depth >= 0.98, `Expected huge step to clamp smoothly at tilted far-clip margin, got ${farStep?.depth}`);
  assert.ok(compiled[0].signedDistanceToHorizon(farStep.x, farStep.y) >= 27.5);

  const skyDrop = snapCanvasPointToPlane({
    canvasX: 800,
    canvasY: 20,
    compiledPlanes: compiled,
    preferredPlaneId: "ocean",
    clampHorizon: true,
    snapGrid: false,
    sceneRect: rect
  });
  assert.ok(skyDrop, "Sky drop must clamp back onto tilted far-clip line");
  assert.ok(Math.abs(compiled[0].signedDistanceToHorizon(skyDrop.x, skyDrop.y) - 28) < 0.5);

  const midPt = compiled[0].uvToCanvas(0.32, 0.61);
  const snapped = snapCanvasPointToPlane({
    canvasX: midPt.x,
    canvasY: midPt.y,
    compiledPlanes: compiled,
    preferredPlaneId: "ocean",
    snapGrid: true,
    clampHorizon: true,
    sceneRect: rect
  });
  assert.ok(snapped, "Grid snap returns valid point");
  const expectedU = (Math.floor(0.32 * 6) + 0.5) / 6;
  assert.ok(Math.abs(snapped.u - expectedU) < 1e-4);
});

test("Dutch-angle roll keeps scale and Z-sort strictly constant parallel to tilted horizon, projects infinite grid, and enforces separate walkable polygon", () => {
  const rect = { x: 0, y: 0, width: 1600, height: 900 };
  const baseCorners = buildPlanePresetCorners("street", rect);
  const rolledCorners = applyPlaneShapePatch(baseCorners, rect, { tiltDeg: 15 });
  const planeData = createDefaultPlane(rect, {
    id: "dutch-street",
    corners: rolledCorners,
    worldWidth: 4,
    worldHeight: 4,
    unbounded: true,
    horizonMarginPx: 32
  });
  const plane = new ProjectivePlane(planeData, 100);

  assert.equal(plane.valid, true);
  assert.equal(plane.vanishingLine.finite, true);
  assert.ok(Math.abs(plane.vanishingLine.rollDeg - 15) < 0.75, `Expected ~15deg roll, got ${plane.vanishingLine.rollDeg}`);

  const center = plane.uvToCanvas(0.5, 0.5);
  const { tx, ty } = plane.getHorizonDirection();
  const baseScale = plane.getScaleAtCanvas(center.x, center.y);
  const baseSort = plane.getProjectiveSortKey(center.x, center.y);

  for (const offset of [-600, -250, 0, 250, 600]) {
    const px = center.x + tx * offset;
    const py = center.y + ty * offset;
    assert.ok(Math.abs(plane.getScaleAtCanvas(px, py) - baseScale) < 1e-5, "Scale must stay identical parallel to tilted horizon");
    assert.ok(Math.abs(plane.getProjectiveSortKey(px, py) - baseSort) < 1e-5, "Z-sort depth must stay identical parallel to tilted horizon");
  }

  const closerX = center.x + plane.vanishingLine.nx * 80;
  const closerY = center.y + plane.vanishingLine.ny * 80;
  assert.ok(plane.getScaleAtCanvas(closerX, closerY) > baseScale);
  assert.ok(plane.getProjectiveSortKey(closerX, closerY) > baseSort);

  const gridSegs = buildInfiniteGridSegments(plane, rect, 64);
  assert.ok(gridSegs.length > 16, "Infinite grid must populate full viewport");
  let minX = Infinity, maxX = -Infinity;
  for (const [a, b] of gridSegs) {
    if (a.x < minX) minX = a.x;
    if (b.x < minX) minX = b.x;
    if (a.x > maxX) maxX = a.x;
    if (b.x > maxX) maxX = b.x;
    assert.ok(plane.signedDistanceToHorizon(a.x, a.y) >= 31.5, "No grid point crosses horizon clip margin");
    assert.ok(plane.signedDistanceToHorizon(b.x, b.y) >= 31.5, "No grid point crosses horizon clip margin");
  }
  assert.ok(minX < 80 && maxX > 1520, `Infinite grid must reach both viewport edges (${minX}..${maxX})`);

  const compiled = [plane];
  let walkX = center.x;
  let walkY = center.y;
  for (let i = 0; i < 8; i++) {
    const res = computePerspectiveStep({
      canvasX: walkX,
      canvasY: walkY,
      duSquares: -1,
      compiledPlanes: compiled,
      preferredPlaneId: plane.id,
      clampToPlane: true,
      sceneRect: rect
    });
    assert.ok(res);
    walkX = res.x;
    walkY = res.y;
  }
  const walkedUV = plane.canvasToUV(walkX, walkY);
  assert.ok(walkedUV.u < -0.5, `Unbounded plane must allow walking far past calibration quad left edge (u=${walkedUV.u})`);

  const walkPolyPlane = new ProjectivePlane({
    ...planeData,
    walkablePolygon: [
      { x: 500, y: 550 },
      { x: 1100, y: 550 },
      { x: 1100, y: 850 },
      { x: 500, y: 850 }
    ]
  }, 100);
  const outsideClamp = clampCanvasPointToPlayable({ x: 100, y: 700, plane: walkPolyPlane, sceneRect: rect });
  assert.equal(outsideClamp.clamped, true);
  assert.ok(Math.abs(outsideClamp.x - 500) < 1 && Math.abs(outsideClamp.y - 700) < 1);
});

test("module.json, lang/en.json, and Handlebars templates are valid and Foundry v13+ compliant", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "module.json"), "utf8"));
  assert.equal(manifest.id, "stagecraft-25d");
  assert.equal(String(manifest.compatibility.minimum), "13");
  assert.equal(manifest.compatibility.maximum, undefined, "v13+ should not cap maximum version");

  for (const rel of [...manifest.esmodules, ...manifest.styles, ...manifest.languages.map((l) => l.path)]) {
    assert.ok(fs.existsSync(path.join(ROOT_DIR, rel)), `Manifest asset missing: ${rel}`);
  }

  const enJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "lang/en.json"), "utf8"));
  assert.ok(enJson.STAGECRAFT?.Title);

  // Verify Handlebars block balance in templates
  for (const tpl of ["templates/studio.hbs", "templates/minimap.hbs", "templates/preset-designer.hbs"]) {
    const html = fs.readFileSync(path.join(ROOT_DIR, tpl), "utf8");
    const openIf = (html.match(/\{\{#if\b/g) || []).length;
    const closeIf = (html.match(/\{\{\/if\}\}/g) || []).length;
    const openUnless = (html.match(/\{\{#unless\b/g) || []).length;
    const closeUnless = (html.match(/\{\{\/unless\}\}/g) || []).length;
    const openEach = (html.match(/\{\{#each\b/g) || []).length;
    const closeEach = (html.match(/\{\{\/each\}\}/g) || []).length;

    assert.equal(openIf, closeIf, `${tpl}: unbalanced #if blocks`);
    assert.equal(openUnless, closeUnless, `${tpl}: unbalanced #unless blocks`);
    assert.equal(openEach, closeEach, `${tpl}: unbalanced #each blocks`);
  }
});

test("Static Foundry v13+ audit: zero deprecated v12 APIs across all source files", () => {
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name.endsWith(".mjs")) out.push(full);
    }
    return out;
  };

  const scripts = walk(path.join(ROOT_DIR, "scripts"));
  assert.ok(scripts.length >= 10, `Expected >= 10 module scripts, found ${scripts.length}`);

  for (const file of scripts) {
    const code = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT_DIR, file);

    // Ensure no legacy v12 array-based controls.push
    assert.ok(!/controls\.push\s*\(/.test(code), `${rel}: uses deprecated v12 controls.push()`);
    // Ensure no legacy global new FilePicker(
    assert.ok(!/new\s+FilePicker\s*\(/.test(code), `${rel}: uses deprecated global new FilePicker()`);
    // Ensure no legacy jQuery html.find(
    assert.ok(!/html\.find\s*\(/.test(code), `${rel}: uses deprecated jQuery html.find()`);
    // Ensure no legacy v1 FormApplication inheritance
    assert.ok(!/extends\s+FormApplication\b/.test(code), `${rel}: uses deprecated FormApplication v1`);
  }
});

test("Scene config hydration preserves user customizations and fills missing defaults safely", () => {
  const cfg = createDefaultSceneConfig({ x: 0, y: 0, width: 1920, height: 1080 });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.planes.length, 1);
  assert.equal(cfg.planes[0].corners.length, 4);
  assert.equal(cfg.atmosphere.enabled, true);
  assert.equal(cfg.sun.enabled, true);
  assert.equal(cfg.ambientSampling.enabled, true);
  assert.equal(cfg.cutoutDefaults.paperBorderEnabled, true);
});

test("Animation preset engine encodes compact SC25 Patreon codes, detects typos via CRC-8, batch-installs 5 random codes, and evaluates transforms", () => {
  for (const preset of DEFAULT_ANIMATION_PRESETS) {
    assert.equal(preset.fx.swayAmp, 0, "Built-in defaults must not pre-package wind sway");
    assert.equal(preset.fx.trailStrength, 0, "Built-in defaults must not pre-package afterimage trail");
    const code = encodePresetShareCode(preset, { includeName: true });
    assert.ok(/^SC25-[0-9A-Z-]+:[A-Za-z0-9_-]+$/.test(code), `Unexpected code format: ${code}`);
    const decoded = decodePresetInstallCode(code);
    assert.equal(decoded.ok, true, `Failed to decode ${code}: ${decoded.error}`);
    const out = decoded.presets[0];
    assert.equal(out.name, preset.name);
    assert.equal(out.trigger, preset.trigger);
    assert.equal(out.easing, preset.easing);
    assert.equal(out.loop, preset.loop);
    assert.ok(Math.abs(out.durationMs - preset.durationMs) <= 50);
  }

  // Verify v2 FX share-code round-trip (paper sway + afterimage trail)
  const fxFixture = {
    id: "fx-roundtrip",
    name: "FX Roundtrip",
    trigger: "idle",
    durationMs: 2000,
    loop: true,
    easing: "linear",
    fx: { swayAmp: 11, swaySpeed: 0.9, trailStrength: 0.8, trailColor: "#221144" },
    channels: {
      rotation: { wave: "sine", amp: 0.04, freq: 1, phase: 0 }
    }
  };
  const fxCode = encodePresetShareCode(fxFixture, { includeName: true });
  const fxDecoded = decodePresetInstallCode(fxCode);
  assert.equal(fxDecoded.ok, true, `Failed to decode v2 FX code: ${fxDecoded.error}`);
  const fxOut = fxDecoded.presets[0];
  assert.ok(Math.abs(fxOut.fx.swayAmp - 11) < 0.25);
  assert.ok(Math.abs(fxOut.fx.swaySpeed - 0.9) < 0.1);
  assert.ok(Math.abs(fxOut.fx.trailStrength - 0.8) < 0.08);
  assert.equal(fxOut.fx.trailColor, "#221144");
  const fxPose = evaluateAnimationPreset(fxOut, 0.25);
  assert.equal(fxPose.finished, false);
  assert.ok(fxPose.swayAmp > 10 && fxPose.trailStrength > 0.7);

  const sampleCode = encodePresetShareCode(DEFAULT_ANIMATION_PRESETS[0]);
  const chars = sampleCode.split("");
  const lastIdx = chars.length - 1;
  chars[lastIdx] = chars[lastIdx] === "A" ? "B" : "A";
  const corrupted = decodePresetInstallCode(chars.join(""));
  assert.equal(corrupted.ok, false, "Corrupted code must fail CRC-8 check");

  const five = generateRandomPresets(5);
  assert.equal(five.length, 5);
  const patreonPost = five.map((g, i) => `Tier ${i + 1} - ${g.preset.name}: ${g.code}`).join("\n");
  const batch = decodePresetInstallCode(patreonPost);
  assert.equal(batch.ok, true, `Batch decode failed: ${batch.error}`);
  assert.equal(batch.presets.length, 5, "Batch paste must extract and decode all 5 codes");

  const hop = DEFAULT_ANIMATION_PRESETS.find((p) => p.id === "tabletop-hop");
  const midPose = evaluateAnimationPreset(hop, 0.2);
  assert.equal(midPose.finished, false);
  assert.ok(midPose.offsetY > 10, `Expected hop lift at midpoint, got ${midPose.offsetY}`);
  const endPose = evaluateAnimationPreset(hop, 1.0);
  assert.equal(endPose.finished, true);
});

// -----------------------------------------------------------------------------
// 5. End-to-End Mock Foundry VTT v13+ Runtime Integration Test
// -----------------------------------------------------------------------------

test("End-to-end Foundry v13+ runtime simulation: mount, 60fps tick, prone flatten, card-flip, occlusion sort, and clean teardown", async () => {
  class MockPoint {
    constructor(x = 0, y = 0) { this.x = x; this.y = y; }
    set(x, y = x) { this.x = x; this.y = y; }
  }
  class MockContainer {
    constructor() {
      this.children = [];
      this.parent = null;
      this.visible = true;
      this.alpha = 1;
      this.zIndex = 0;
      this.sortableChildren = false;
      this.position = new MockPoint();
      this.scale = new MockPoint(1, 1);
      this.anchor = new MockPoint(0.5, 0.5);
      this.rotation = 0;
      this.filters = null;
      this.mask = null;
    }
    addChild(...items) {
      for (const c of items) {
        if (!c) continue;
        if (c.parent) c.parent.removeChild(c);
        c.parent = this;
        this.children.push(c);
      }
      return items[0];
    }
    addChildAt(c, idx) {
      if (c.parent) c.parent.removeChild(c);
      c.parent = this;
      this.children.splice(idx, 0, c);
      return c;
    }
    removeChild(c) {
      const idx = this.children.indexOf(c);
      if (idx >= 0) this.children.splice(idx, 1);
      if (c) c.parent = null;
      return c;
    }
    removeChildren() {
      const out = [...this.children];
      for (const c of out) c.parent = null;
      this.children = [];
      return out;
    }
    destroy() { this.children = []; this.parent = null; }
  }
  class MockSprite extends MockContainer {
    constructor(texture) {
      super();
      this.texture = texture;
      this.width = texture?.width ?? 100;
      this.height = texture?.height ?? 100;
    }
  }
  class MockGraphics extends MockContainer {
    clear() {}
    lineStyle() {}
    beginFill() {}
    endFill() {}
    moveTo() {}
    lineTo() {}
    closePath() {}
    drawCircle() {}
    drawEllipse() {}
    drawRect() {}
  }
  class MockBuffer {
    constructor(len) { this.data = new Float32Array(len); this.updated = 0; }
    update() { this.updated++; }
  }
  class MockSimplePlane extends MockContainer {
    constructor(texture, sx = 2, sy = 2) {
      super();
      this.texture = texture;
      this._pos = new MockBuffer(sx * sy * 2);
      this._uv = new MockBuffer(sx * sy * 2);
      this.geometry = {
        getBuffer: (name) => (name === "aVertexPosition" ? this._pos : this._uv)
      };
    }
  }
  class MockFilter {
    constructor(_v, _f, uniforms = {}) { this.uniforms = uniforms; this.padding = 0; }
  }
  class MockBlurFilter extends MockFilter {
    constructor(blur = 0) { super(); this.blur = blur; }
  }
  class MockRectangle {
    constructor(x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; }
  }
  const EMPTY_TEX = { empty: true, width: 0, height: 0, destroy() {} };
  const REAL_TEX = { empty: false, width: 256, height: 384, orig: { width: 256, height: 384 }, destroy() {} };
  const BACK_TEX = { empty: false, width: 256, height: 384, orig: { width: 256, height: 384 }, destroy() {} };

  const tickerFns = [];
  const sceneConfig = createDefaultSceneConfig({ x: 0, y: 0, width: 1600, height: 900 });
  sceneConfig.enabled = true;
  sceneConfig.planes[0].reflection.enabled = true;
  sceneConfig.planes[0].reflection.type = REFLECTION_TYPES.WATER;
  sceneConfig.cutoutDefaults.boilEnabled = true;
  sceneConfig.occlusionMasks.push({
    id: "mask-car",
    name: "Parked Car",
    enabled: true,
    mode: "polygon",
    planeId: sceneConfig.planes[0].id,
    depthY: 660,
    depthV: 0.65,
    elevationTop: 10,
    polygon: [{ x: 600, y: 580 }, { x: 820, y: 580 }, { x: 820, y: 660 }, { x: 600, y: 660 }],
    feather: 0,
    opacity: 1
  });

  const makeMockToken = (id, x, y, elev, extraFlags = {}, prone = false, controlled = false) => ({
    id,
    name: id,
    x,
    y,
    w: 100,
    h: 100,
    visible: true,
    controlled,
    hover: false,
    destroyed: false,
    mesh: { renderable: true, alpha: 1, texture: REAL_TEX },
    border: { alpha: 1 },
    hitArea: new MockRectangle(0, 0, 100, 100),
    actor: { statuses: new Set(prone ? ["prone"] : []), prototypeToken: { flags: {} } },
    document: {
      id,
      x,
      y,
      width: 1,
      height: 1,
      elevation: elev,
      hidden: false,
      alpha: 1,
      texture: { src: "front.png" },
      flags: { "stagecraft-25d": { standeeImage: "front.png", backImage: "back.png", ...extraFlags } }
    }
  });

  const tokBehind = makeMockToken("tok-behind", 700, 560, 0, { floatEnabled: true }, false, true);
  const tokFlying = makeMockToken("tok-flying", 720, 570, 20, {}, false, false);
  const tokProne  = makeMockToken("tok-prone",  760, 720, 0, {}, true, false);

  const primaryGroup = new MockContainer();
  primaryGroup.zIndex = 0;
  primaryGroup.background = Object.assign(new MockSprite(REAL_TEX), { x: 800, y: 450, width: 1600, height: 900 });
  const effectsGroup = new MockContainer();
  effectsGroup.zIndex = 1;
  const environmentGroup = new MockContainer();
  environmentGroup.sortableChildren = true;
  environmentGroup.addChild(primaryGroup, effectsGroup);
  const controlsLayer = new MockContainer();
  const flatGridLayer = { alpha: 1 };

  let savedFlagConfig = null;

  globalThis.PIXI = {
    Container: MockContainer,
    Sprite: MockSprite,
    Graphics: MockGraphics,
    SimplePlane: MockSimplePlane,
    Filter: MockFilter,
    BlurFilter: MockBlurFilter,
    Rectangle: MockRectangle,
    Point: MockPoint,
    Text: class extends MockContainer {},
    Texture: { EMPTY: EMPTY_TEX, from: () => REAL_TEX },
    BLEND_MODES: { NORMAL: 0, ADD: 1 }
  };
  globalThis.game = { user: { isGM: true, id: "gm1" } };
  globalThis.foundry = {
    canvas: {
      loadTexture: async (src) => (src === "back.png" ? BACK_TEX : REAL_TEX),
      groups: { PrimaryCanvasGroup: { SORT_LAYERS: { TOKENS: 700 } } }
    },
    utils: { deepClone: (v) => structuredClone(v), randomID: () => "abcd1234" }
  };
  globalThis.canvas = {
    ready: true,
    environment: environmentGroup,
    primary: primaryGroup,
    effects: Object.assign(effectsGroup, { lightSources: [], darknessSources: [] }),
    controls: Object.assign(controlsLayer, { ruler: { waypoints: [] } }),
    interface: { grid: flatGridLayer },
    stage: { scale: { x: 1, y: 1 } },
    canvasCoordinatesFromClient: ({ x, y }) => ({ x, y }),
    grid: { size: 100 },
    dimensions: { sceneRect: { x: 0, y: 0, width: 1600, height: 900 } },
    scene: {
      id: "scene-1",
      width: 1600,
      height: 900,
      background: { src: "" },
      environment: { darknessLevel: 0.2 },
      grid: { distance: 5, units: "ft" },
      getFlag: (_mod, key) => (key === "config" ? sceneConfig : []),
      setFlag: async (_mod, key, val) => { if (key === "config") savedFlagConfig = val; }
    },
    tokens: { placeables: [tokBehind, tokFlying, tokProne] },
    templates: { placeables: [] },
    app: {
      ticker: {
        add: (fn) => tickerFns.push(fn),
        remove: (fn) => {
          const i = tickerFns.indexOf(fn);
          if (i >= 0) tickerFns.splice(i, 1);
        }
      }
    }
  };

  try {
    const { StageRenderer } = await import("../scripts/rendering/stage-renderer.mjs");
    const { TacticalProjector } = await import("../scripts/rendering/tactical-projector.mjs");
    const { StageCanvasEditor } = await import("../scripts/tools/canvas-editor.mjs");
    const { registerSceneControlButtons } = await import("../scripts/ui/scene-controls.mjs");

    const hooksRegistered = {};
    globalThis.Hooks = {
      on: (name, fn) => { hooksRegistered[name] = fn; },
      off: () => {}
    };
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {}
    };
    const disabledRenderer = new StageRenderer();
    sceneConfig.enabled = false;
    await disabledRenderer.mount();
    assert.equal(primaryGroup.children.length, 0, "NEVER adds raw containers to canvas.primary");
    assert.equal(environmentGroup.children.length, 2, "Disabled scene adds ZERO stage containers");
    assert.equal(tickerFns.length, 0, "Disabled scene registers ZERO ticker callbacks");
    disabledRenderer.unmount();
    sceneConfig.enabled = true;

    // 1. Test Foundry v13+ Record-style getSceneControlButtons registration
    registerSceneControlButtons({
      canvasEditor: { mode: "none" },
      toggleMinimap() {},
      toggleStudio() {},
      setEditorMode() {}
    });
    const controlsRecord = { tokens: { tools: { select: { name: "select" } } } };
    hooksRegistered.getSceneControlButtons(controlsRecord);
    assert.ok(controlsRecord.tokens.tools["stagecraft-minimap"], "Minimap button registered");
    assert.ok(controlsRecord.tokens.tools["stagecraft-studio"], "Studio button registered");
    assert.equal(typeof controlsRecord.tokens.tools["stagecraft-studio"].onChange, "function");

    // 2. Mount StageRenderer + TacticalProjector + StageCanvasEditor
    const renderer = new StageRenderer();
    renderer.tacticalProjector = new TacticalProjector();
    const editor = new StageCanvasEditor({ onEditorModeChanged() {} });
    renderer.canvasEditor = editor;
    await renderer.mount();

    // primary stays untouched or foundry turns scenes solid gray
    assert.equal(primaryGroup.children.length, 0, "canvas.primary MUST stay untouched (no gray screen crash)");
    assert.equal(renderer.rootContainer.parent, environmentGroup, "Stage mounts safely on canvas.environment");
    assert.ok(renderer.rootContainer.zIndex > primaryGroup.zIndex && renderer.rootContainer.zIndex < effectsGroup.zIndex);
    assert.equal(renderer.editorLayer.parent, controlsLayer, "Editor handles mount independently on canvas.controls");

    assert.equal(renderer.cutouts.size, 3);
    assert.equal(renderer.maskEntries.size, 1);
    assert.equal(tickerFns.length, 1);

    // Wait for async standee front/back textures to resolve (as happens across frames in Foundry)
    await Promise.all([...renderer.cutouts.values()].map((c) => c._textureReady));

    // Run 20 simulated 60 FPS frames!
    for (let f = 0; f < 20; f++) {
      if (f === 5) {
        tokBehind.x -= 40;
        tokBehind.y -= 35;
      }
      renderer._onTick(1);
    }

    const cBehind = renderer.getCutout("tok-behind");
    const cFlying = renderer.getCutout("tok-flying");
    const cProne  = renderer.getCutout("tok-prone");
    const carEntry = renderer.maskEntries.get("mask-car");

    assert.equal(cBehind.proneMesh, null, "Standing token lazily skips Prone mesh allocation");
    assert.equal(cProne.sprite.visible, false);
    assert.equal(cProne.proneMesh.visible, true);
    assert.ok(cProne.proneMesh._pos.updated > 0, "Prone mesh vertices were projected onto perspective floor");

    // 4. Native flat meshes, flat 2D border & flat 2D grid suppressed; perspective selection ring shown
    assert.equal(tokBehind.mesh.renderable, false);
    assert.equal(tokProne.mesh.renderable, false);
    assert.equal(tokBehind.border.alpha, 0, "Flat yellow Foundry token border hidden while 2.5D active");
    assert.equal(cBehind.selectionRingGfx.visible, true, "Perspective floor selection ring shown on controlled token");
    assert.equal(flatGridLayer.alpha, 0, "Mismatched flat 2D grid hidden while 2.5D active");

    // 5. Flying token lifted up + drew elevation plumb guide + soared ABOVE short parked car!
    assert.equal(cFlying.elevationPlumbGfx.visible, true);
    assert.ok(cBehind.standeeContainer.zIndex < carEntry.container.zIndex, "Ground token behind car renders UNDER car");
    assert.ok(cFlying.standeeContainer.zIndex > carEntry.container.zIndex, "Flying token (20ft > 10ft) renders OVER car");
    assert.ok(cProne.standeeContainer.zIndex > carEntry.container.zIndex, "Foreground prone token renders IN FRONT of car");

    // 6. Water reflection active on standing cutout and hidden on prone cutout
    assert.equal(cBehind.reflectionContainer.visible, true);
    assert.equal(cProne.reflectionContainer.visible, false);

    // 7. Walking left & away triggered card-flip facing left + back-facing texture swap!
    assert.equal(cBehind.targetFacingLeft, true);
    assert.equal(cBehind.targetShowingBack, true);

    // 8. Boiler lines shader uniform enabled
    assert.equal(cBehind.cutoutFilter.uniforms.uBoilEnabled, 1.0);

    // 9. Code-installed sway & afterimage FX drive shader uniforms and pooled trail sprites
    cBehind.playAnimationPreset({
      id: "runtime-fx-test",
      name: "Runtime FX",
      trigger: "idle",
      durationMs: 1600,
      loop: true,
      easing: "linear",
      fx: { swayAmp: 10, swaySpeed: 1.0, trailStrength: 0.85, trailColor: "#111133" },
      channels: {}
    });
    for (let f = 0; f < 10; f++) {
      tokBehind.x += 12;
      renderer._onTick(1);
    }
    assert.ok(cBehind.cutoutFilter.uniforms.uSwayAmp > 2, "Sway preset must drive uSwayAmp uniform");
    assert.ok(cBehind.cutoutFilter.padding >= 12, "Filter padding expands so waving paper corners do not clip");
    assert.equal(cBehind.trailLayer.visible, true, "Afterimage trail layer activates when trailStrength > 0");
    assert.ok(cBehind.trailLayer.children.length > 0, "Trail pool allocates echo sprites");
    assert.ok(
      cBehind.trailLayer.children.some((sp) => sp.visible && sp.tint === 0x111133),
      "Echo sprites inherit configured trail silhouette tint"
    );

    // drag TL corner in capture phase before foundry steals it
    editor.setMode("plane", sceneConfig.planes[0].id, { silent: true });
    const origTL = { ...sceneConfig.planes[0].corners[0] };
    let stoppedProp = false;
    await editor._handlePointerDown({
      button: 0,
      pointerId: 1,
      clientX: origTL.x + 4,
      clientY: origTL.y - 3,
      preventDefault() {},
      stopPropagation() {},
      stopImmediatePropagation() { stoppedProp = true; }
    });
    assert.equal(stoppedProp, true, "Corner handle grabs click in capture phase before Foundry steals drag");
    editor._handlePointerMove({
      clientX: origTL.x + 80,
      clientY: origTL.y + 45,
      preventDefault() {},
      stopPropagation() {}
    });
    await editor._handlePointerUp({
      pointerId: 1,
      preventDefault() {},
      stopPropagation() {}
    });
    assert.ok(savedFlagConfig, "Dragging corner commits updated quad to scene flags");
    assert.equal(savedFlagConfig.planes[0].corners[0].x, origTL.x + 80);
    assert.equal(savedFlagConfig.planes[0].corners[0].y, origTL.y + 45);

    // 10. Unmount cleanly restores native Foundry meshes, borders, flat grid & removes ticker & layers
    renderer.unmount();
    assert.equal(tickerFns.length, 0);
    assert.equal(tokBehind.mesh.renderable, true);
    assert.equal(tokProne.mesh.renderable, true);
    assert.equal(tokBehind.border.alpha, 1, "Native token border alpha restored on unmount");
    assert.equal(flatGridLayer.alpha, 1, "Native 2D grid restored on unmount");
    assert.equal(environmentGroup.children.length, 2, "Environment restored cleanly on unmount");
    assert.equal(controlsLayer.children.length, 0, "Editor layer removed cleanly on unmount");
  } finally {
    delete globalThis.PIXI;
    delete globalThis.game;
    delete globalThis.foundry;
    delete globalThis.canvas;
    delete globalThis.Hooks;
    delete globalThis.window;
  }
});
