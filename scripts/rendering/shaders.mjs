// PixiJS v7 WebGL filters: pass inputSize.zw via vPixelSize varying so fragment shaders never redeclare
// vertex uniforms (avoids ANGLE highp/mediump link failures) and always use inputClamp instead of legacy filterClamp.
import { REFLECTION_TYPES } from "../core/constants.mjs";

const _shaderValidationCache = new Map();

export function hexToRgbArray(hex, fallback = [1, 1, 1]) {
  if (typeof hex !== "string") return fallback;
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    if (!Number.isNaN(r + g + b)) return [r / 255, g / 255, b / 255];
  } else if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r + g + b)) return [r / 255, g / 255, b / 255];
  }
  return fallback;
}

export function rgbArrayToInt(rgb) {
  const r = Math.max(0, Math.min(255, Math.round((rgb[0] ?? 1) * 255)));
  const g = Math.max(0, Math.min(255, Math.round((rgb[1] ?? 1) * 255)));
  const b = Math.max(0, Math.min(255, Math.round((rgb[2] ?? 1) * 255)));
  return (r << 16) | (g << 8) | b;
}

export const STAGE_FILTER_VERTEX = /* glsl */ `precision highp float;

attribute vec2 aVertexPosition;
uniform mat3 projectionMatrix;
uniform vec4 inputSize;
uniform vec4 outputFrame;

varying vec2 vTextureCoord;
varying vec2 vPixelSize;

vec4 filterVertexPosition(void) {
  vec2 position = aVertexPosition * max(outputFrame.zw, vec2(0.0)) + outputFrame.xy;
  return vec4((projectionMatrix * vec3(position, 1.0)).xy, 0.0, 1.0);
}

vec2 filterTextureCoord(void) {
  return aVertexPosition * (outputFrame.zw * inputSize.zw);
}

void main(void) {
  gl_Position = filterVertexPosition();
  vTextureCoord = filterTextureCoord();
  vPixelSize = inputSize.zw;
}
`;

export const PAPER_CUTOUT_FRAGMENT = /* glsl */ `precision highp float;

varying vec2 vTextureCoord;
varying vec2 vPixelSize;

uniform sampler2D uSampler;
uniform vec4 inputClamp;

uniform float uTime;
uniform float uBoilEnabled;
uniform float uBoilIntensity;
uniform float uBoilFps;

uniform float uBorderEnabled;
uniform float uBorderWidth;
uniform vec3 uBorderColor;

uniform vec3 uAmbientColor;
uniform float uAmbientStrength;

uniform vec3 uHorizonColor;
uniform float uHazeAmount;

uniform float uHitFlash;
uniform float uFadeAlpha;

uniform float uSwayAmp;
uniform float uSwaySpeed;

float scHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float scNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(scHash21(i), scHash21(i + vec2(1.0, 0.0)), u.x),
    mix(scHash21(i + vec2(0.0, 1.0)), scHash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

vec4 sampleClamped(vec2 uv) {
  return texture2D(uSampler, clamp(uv, inputClamp.xy, inputClamp.zw));
}

void main(void) {
  vec2 pxSize = vPixelSize;
  vec2 normUV = (vTextureCoord - inputClamp.xy) / max(vec2(0.0001), inputClamp.zw - inputClamp.xy);

  float qStep = floor(uTime * max(1.0, uBoilFps));
  vec2 boilOffset = vec2(0.0);
  float edgeJitter = 1.0;

  if (uBoilEnabled > 0.5) {
    vec2 nCoord = normUV * 18.0 + vec2(qStep * 7.13, qStep * 13.71);
    float nx = scNoise(nCoord) - 0.5;
    float ny = scNoise(nCoord + vec2(31.7, 19.3)) - 0.5;
    boilOffset = vec2(nx, ny) * uBoilIntensity * pxSize * 1.45;
    edgeJitter = 0.72 + scNoise(normUV * 26.0 + vec2(qStep * 5.3, qStep * 11.1)) * 0.68;
  }

  vec2 sampleUV = vTextureCoord + boilOffset * 0.45;
  if (abs(uSwayAmp) > 0.05) {
    // Feet stay pinned at normUV.y = 1 while upper cutout flexes organically like paper in the wind.
    float pin = pow(max(0.0001, clamp(1.0 - normUV.y, 0.0, 1.0)), 1.65);
    float spd = max(0.15, uSwaySpeed);
    float wave = sin(uTime * spd * 6.28318 + normUV.y * 3.2) * 0.72
               + sin(uTime * spd * 11.3 - normUV.y * 5.0) * 0.28;
    sampleUV.x += wave * uSwayAmp * pin * pxSize.x;
    sampleUV.y += abs(wave) * abs(uSwayAmp) * 0.14 * pin * pxSize.y;
  }
  vec4 base = sampleClamped(sampleUV);

  float alpha = base.a;
  vec3 outRgb = alpha > 0.001 ? (base.rgb / alpha) : vec3(0.0);
  float outAlpha = alpha;

  if (max(uBorderEnabled, uBoilEnabled) > 0.5) {
    float radiusPx = (uBorderEnabled > 0.5 ? max(1.0, uBorderWidth) : 1.8) * edgeJitter;
    vec2 r = radiusPx * pxSize;

    float aMax = alpha;
    aMax = max(aMax, sampleClamped(sampleUV + vec2( r.x,  0.0)).a);
    aMax = max(aMax, sampleClamped(sampleUV + vec2(-r.x,  0.0)).a);
    aMax = max(aMax, sampleClamped(sampleUV + vec2( 0.0,  r.y)).a);
    aMax = max(aMax, sampleClamped(sampleUV + vec2( 0.0, -r.y)).a);
    aMax = max(aMax, sampleClamped(sampleUV + vec2( r.x * 0.707,  r.y * 0.707)).a);
    aMax = max(aMax, sampleClamped(sampleUV + vec2(-r.x * 0.707,  r.y * 0.707)).a);
    aMax = max(aMax, sampleClamped(sampleUV + vec2( r.x * 0.707, -r.y * 0.707)).a);
    aMax = max(aMax, sampleClamped(sampleUV + vec2(-r.x * 0.707, -r.y * 0.707)).a);

    float borderMask = smoothstep(0.18, 0.55, aMax) * (1.0 - smoothstep(0.35, 0.85, alpha));
    if (uBorderEnabled > 0.5 && borderMask > 0.01) {
      outRgb = mix(outRgb, uBorderColor, borderMask);
      outAlpha = max(outAlpha, borderMask * 0.96);
    }

    if (uBoilEnabled > 0.5) {
      vec2 rInk = (radiusPx + max(1.2, uBoilIntensity * 0.9)) * pxSize;
      float inkMax = aMax;
      inkMax = max(inkMax, sampleClamped(sampleUV + boilOffset + vec2( rInk.x,  0.0)).a);
      inkMax = max(inkMax, sampleClamped(sampleUV + boilOffset + vec2(-rInk.x,  0.0)).a);
      inkMax = max(inkMax, sampleClamped(sampleUV + boilOffset + vec2( 0.0,  rInk.y)).a);
      inkMax = max(inkMax, sampleClamped(sampleUV + boilOffset + vec2( 0.0, -rInk.y)).a);

      float outerRing = smoothstep(0.15, 0.55, inkMax) * (1.0 - smoothstep(0.35, 0.85, uBorderEnabled > 0.5 ? aMax : alpha));
      if (outerRing > 0.01) {
        outRgb = mix(outRgb, vec3(0.11, 0.10, 0.14), outerRing * 0.88);
        outAlpha = max(outAlpha, outerRing * 0.92);
      }
    }
  }

  float lum = dot(outRgb, vec3(0.299, 0.587, 0.114));
  vec3 litRgb = outRgb * mix(vec3(1.0), uAmbientColor, clamp(uAmbientStrength, 0.0, 1.0));
  litRgb += uAmbientColor * (0.04 * uAmbientStrength * (1.0 - lum));
  outRgb = mix(clamp(litRgb, 0.0, 1.5), uHorizonColor, clamp(uHazeAmount, 0.0, 0.88));

  if (uHitFlash > 0.001) {
    outRgb = mix(outRgb, vec3(1.0, 0.78, 0.74), clamp(uHitFlash, 0.0, 1.0) * 0.65);
  }

  float finalAlpha = clamp(outAlpha * uFadeAlpha, 0.0, 1.0);
  gl_FragColor = vec4(outRgb * finalAlpha, finalAlpha);
}
`;

export const REFLECTION_FRAGMENT = /* glsl */ `precision highp float;

varying vec2 vTextureCoord;
varying vec2 vPixelSize;

uniform sampler2D uSampler;
uniform vec4 inputClamp;

uniform float uTime;
uniform float uMode; // 1=water 2=floor 3=marble 4=wet
uniform float uOpacity;
uniform float uRippleSpeed;
uniform float uRippleStrength;
uniform vec3 uTint;

float rfHash(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float rfNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(rfHash(i), rfHash(i + vec2(1.0, 0.0)), u.x),
    mix(rfHash(i + vec2(0.0, 1.0)), rfHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float rfFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    v += a * rfNoise(p);
    p *= 2.04;
    a *= 0.5;
  }
  return v;
}

void main(void) {
  vec2 span = max(vec2(0.0001), inputClamp.zw - inputClamp.xy);
  vec2 normUV = (vTextureCoord - inputClamp.xy) / span;
  vec2 uv = vTextureCoord;

  float maskFactor = 1.0;
  float yFadeBase = max(0.0001, clamp(1.0 - normUV.y, 0.0, 1.0));
  float distFade = pow(yFadeBase, 1.25);

  if (uMode < 1.5) {
    float t = uTime * max(0.1, uRippleSpeed);
    float w1 = sin(normUV.y * 44.0 - t * 3.8 + normUV.x * 6.0);
    float w2 = sin(normUV.y * 92.0 + t * 2.4 - normUV.x * 11.0) * 0.45;
    uv.x += (w1 + w2) * (1.5 + normUV.y * 5.5) * uRippleStrength * vPixelSize.x;
    uv.y += cos(normUV.y * 36.0 - t * 3.1) * 0.9 * uRippleStrength * vPixelSize.y;
    distFade = pow(yFadeBase, 1.05);
  } else if (uMode < 2.5) {
    distFade = pow(yFadeBase, 1.45);
  } else if (uMode < 3.5) {
    float vein = sin((normUV.x * 8.0 + normUV.y * 5.0) + rfFbm(normUV * 6.5) * 4.2);
    maskFactor = 0.72 + 0.28 * smoothstep(-0.2, 0.8, vein);
    uv.x += (rfNoise(normUV * 16.0) - 0.5) * 1.4 * vPixelSize.x;
    distFade = pow(yFadeBase, 1.35);
  } else {
    maskFactor = smoothstep(0.32, 0.66, rfFbm(normUV * 4.5 + vec2(1.7, 3.1)));
    uv.x += (rfNoise(normUV * 42.0 + vec2(0.0, uTime * 0.6)) - 0.5) * 2.4 * uRippleStrength * vPixelSize.x;
    distFade = pow(yFadeBase, 1.15);
  }

  vec4 tex = texture2D(uSampler, clamp(uv, inputClamp.xy, inputClamp.zw));
  float a = tex.a;
  vec3 rgb = a > 0.001 ? (tex.rgb / a) : vec3(0.0);
  rgb = mix(rgb, rgb * uTint, 0.42);
  float finalAlpha = clamp(a * uOpacity * distFade * maskFactor, 0.0, 1.0);
  gl_FragColor = vec4(rgb * finalAlpha, finalAlpha);
}
`;

export const SHADOW_SILHOUETTE_FRAGMENT = /* glsl */ `precision highp float;

varying vec2 vTextureCoord;
varying vec2 vPixelSize;

uniform sampler2D uSampler;
uniform vec4 inputClamp;

uniform vec3 uShadowColor;
uniform float uShadowAlpha;

void main(void) {
  vec4 tex = texture2D(uSampler, clamp(vTextureCoord, inputClamp.xy, inputClamp.zw));
  vec2 span = max(vec2(0.0001), inputClamp.zw - inputClamp.xy);
  float normY = clamp((vTextureCoord.y - inputClamp.y) / span.y, 0.0, 1.0);
  float finalAlpha = tex.a * clamp(uShadowAlpha, 0.0, 1.0) * mix(0.68, 1.0, normY);
  gl_FragColor = vec4(uShadowColor * finalAlpha, finalAlpha);
}
`;

// Pre-flight compile/link check against live WebGL so rejected shaders fall back cleanly instead of hiding tokens.
export function validateFilterShaders(name, vertSrc, fragSrc, glOverride = null) {
  const gl = glOverride ?? globalThis.canvas?.app?.renderer?.gl ?? null;
  if (!gl || typeof gl.createProgram !== "function") return true;

  const cacheKey = `${name}:${gl._scId ?? (gl._scId = Math.random())}`;
  if (_shaderValidationCache.has(cacheKey)) return _shaderValidationCache.get(cacheKey);

  let vs = null, fs = null, prog = null;
  try {
    vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vertSrc);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      console.error(`[stagecraft-25d] ${name} vertex shader compile failed:`, gl.getShaderInfoLog(vs));
      _shaderValidationCache.set(cacheKey, false);
      return false;
    }

    fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fragSrc);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      console.error(`[stagecraft-25d] ${name} fragment shader compile failed:`, gl.getShaderInfoLog(fs));
      _shaderValidationCache.set(cacheKey, false);
      return false;
    }

    prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error(`[stagecraft-25d] ${name} shader program link failed:`, gl.getProgramInfoLog(prog));
      _shaderValidationCache.set(cacheKey, false);
      return false;
    }

    _shaderValidationCache.set(cacheKey, true);
    return true;
  } catch (err) {
    console.error(`[stagecraft-25d] ${name} shader validation failed:`, err);
    _shaderValidationCache.set(cacheKey, false);
    return false;
  } finally {
    if (prog) gl.deleteProgram?.(prog);
    if (vs) gl.deleteShader?.(vs);
    if (fs) gl.deleteShader?.(fs);
  }
}

export function reflectionTypeToMode(type) {
  switch (type) {
    case REFLECTION_TYPES.WATER: return 1.0;
    case REFLECTION_TYPES.FLOOR: return 2.0;
    case REFLECTION_TYPES.MARBLE: return 3.0;
    case REFLECTION_TYPES.WET_STREET: return 4.0;
    default: return 0.0;
  }
}

export function createShadowSilhouetteFilter() {
  if (!globalThis.PIXI?.Filter) return null;
  if (!validateFilterShaders("shadow", STAGE_FILTER_VERTEX, SHADOW_SILHOUETTE_FRAGMENT)) return null;
  const f = new PIXI.Filter(STAGE_FILTER_VERTEX, SHADOW_SILHOUETTE_FRAGMENT, {
    uShadowColor: new Float32Array([0.035, 0.05, 0.1]),
    uShadowAlpha: 0.5
  });
  f.padding = 4;
  return f;
}

export function createPaperCutoutFilter() {
  if (!globalThis.PIXI?.Filter) return null;
  if (!validateFilterShaders("cutout", STAGE_FILTER_VERTEX, PAPER_CUTOUT_FRAGMENT)) return null;
  const f = new PIXI.Filter(STAGE_FILTER_VERTEX, PAPER_CUTOUT_FRAGMENT, {
    uTime: 0,
    uBoilEnabled: 0,
    uBoilIntensity: 1.6,
    uBoilFps: 8,
    uBorderEnabled: 1,
    uBorderWidth: 3.0,
    uBorderColor: new Float32Array([0.97, 0.95, 0.91]),
    uAmbientColor: new Float32Array([1.0, 1.0, 1.0]),
    uAmbientStrength: 0.5,
    uHorizonColor: new Float32Array([0.62, 0.71, 0.78]),
    uHazeAmount: 0.0,
    uHitFlash: 0.0,
    uFadeAlpha: 1.0,
    uSwayAmp: 0.0,
    uSwaySpeed: 1.0
  });
  f.padding = 12;
  return f;
}

export function createReflectionFilter() {
  if (!globalThis.PIXI?.Filter) return null;
  if (!validateFilterShaders("reflection", STAGE_FILTER_VERTEX, REFLECTION_FRAGMENT)) return null;
  const f = new PIXI.Filter(STAGE_FILTER_VERTEX, REFLECTION_FRAGMENT, {
    uTime: 0,
    uMode: 1.0,
    uOpacity: 0.45,
    uRippleSpeed: 1.2,
    uRippleStrength: 1.0,
    uTint: new Float32Array([0.77, 0.87, 0.97])
  });
  f.padding = 10;
  return f;
}
