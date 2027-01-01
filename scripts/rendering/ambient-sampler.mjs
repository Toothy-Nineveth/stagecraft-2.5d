import { FLICKER_TYPES } from "../core/constants.mjs";
import { getSceneRect } from "../core/foundry-compat.mjs";
import { hexToRgbArray } from "./shaders.mjs";

const MAX_CACHE_DIM = 512;

export function rgbToHex(r, g, b) {
  const b2h = (v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, "0");
  return `#${b2h(r)}${b2h(g)}${b2h(b)}`;
}

export function evaluateLightFlicker(flickerType, timeSec, seed = 0) {
  switch (flickerType) {
    case FLICKER_TYPES.TORCH:
      return 0.84 + 0.11 * Math.sin(timeSec * 9.3 + seed) + 0.07 * Math.sin(timeSec * 23.1 + seed * 2.1);
    case FLICKER_TYPES.NEON: {
      const wave = Math.sin(timeSec * 3.7 + seed) * Math.sin(timeSec * 19.3 + seed * 3.0);
      return wave < -0.78 ? 0.35 : 0.96 + 0.04 * Math.sin(timeSec * 60.0);
    }
    case FLICKER_TYPES.PULSE:
      return 0.65 + 0.35 * (0.5 + 0.5 * Math.sin(timeSec * 2.6 + seed));
    default:
      return 1.0;
  }
}

export class AmbientColorSampler {
  constructor() {
    this._cachedSrc = null;
    this._imageData = null;
    this._cacheW = 0;
    this._cacheH = 0;
    this._sceneRect = { x: 0, y: 0, width: 1600, height: 900 };
    this._loadingPromise = null;
  }

  async loadSceneBackground(scene = globalThis.canvas?.scene) {
    const src = scene?.background?.src ?? "";
    this._sceneRect = getSceneRect();
    if (!src) {
      this._cachedSrc = null;
      this._imageData = null;
      return false;
    }
    if (this._cachedSrc === src && this._imageData) return true;
    if (this._loadingPromise) return this._loadingPromise;

    this._loadingPromise = this._decodeImage(src).finally(() => {
      this._loadingPromise = null;
    });
    return this._loadingPromise;
  }

  _decodeImage(src) {
    return new Promise((resolve) => {
      if (typeof Image === "undefined" || typeof document === "undefined") return resolve(false);
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        try {
          const nw = img.naturalWidth || img.width || 1;
          const nh = img.naturalHeight || img.height || 1;
          const scale = Math.min(1, MAX_CACHE_DIM / Math.max(nw, nh));
          const w = Math.max(1, Math.round(nw * scale));
          const h = Math.max(1, Math.round(nh * scale));

          const off = document.createElement("canvas");
          off.width = w;
          off.height = h;
          const ctx = off.getContext("2d", { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, w, h);

          this._imageData = ctx.getImageData(0, 0, w, h);
          this._cacheW = w;
          this._cacheH = h;
          this._cachedSrc = src;
          resolve(true);
        } catch {
          // cors tainted canvas, bail quietly lmao
          this._imageData = null;
          this._cachedSrc = src;
          resolve(false);
        }
      };
      img.onerror = () => { this._imageData = null; resolve(false); };
      img.src = src;
    });
  }

  samplePhotoAt(canvasX, canvasY, radiusPx = 18) {
    if (!this._imageData || this._cacheW <= 0 || this._cacheH <= 0) {
      return { r: 1, g: 1, b: 1, luminance: 1, valid: false };
    }

    const rect = this._sceneRect;
    const u = (canvasX - rect.x) / Math.max(1, rect.width);
    const v = (canvasY - rect.y) / Math.max(1, rect.height);
    if (u < -0.05 || u > 1.05 || v < -0.05 || v > 1.05) {
      return { r: 1, g: 1, b: 1, luminance: 1, valid: false };
    }

    const cx = Math.min(this._cacheW - 1, Math.max(0, Math.round(u * (this._cacheW - 1))));
    const cy = Math.min(this._cacheH - 1, Math.max(0, Math.round(v * (this._cacheH - 1))));
    const rc = Math.max(1, Math.round((radiusPx / Math.max(1, rect.width)) * this._cacheW));
    const data = this._imageData.data;

    let sr = 0, sg = 0, sb = 0;
    const addTap = (tx, ty, w) => {
      const px = Math.min(this._cacheW - 1, Math.max(0, tx));
      const py = Math.min(this._cacheH - 1, Math.max(0, ty));
      const idx = (py * this._cacheW + px) * 4;
      sr += (data[idx] / 255) * w;
      sg += (data[idx + 1] / 255) * w;
      sb += (data[idx + 2] / 255) * w;
    };

    addTap(cx, cy, 2);
    addTap(cx - rc, cy, 1);
    addTap(cx + rc, cy, 1);
    addTap(cx, cy - rc, 1);
    addTap(cx, cy + rc, 1);

    const r = sr / 6, g = sg / 6, b = sb / 6;
    return { r, g, b, luminance: 0.299 * r + 0.587 * g + 0.114 * b, valid: true };
  }

  sampleHorizonColor(plane) {
    if (!this._imageData || !plane) return null;
    const rect = this._sceneRect;
    const seg = plane.getHorizonLineSegment?.(rect, -14);
    const samples = [];

    if (seg) {
      const [p0, p1] = seg;
      for (let i = 0; i < 12; i++) {
        const t = 0.1 + 0.8 * ((i + 0.5) / 12);
        const sx = p0.x + (p1.x - p0.x) * t;
        const sy = p0.y + (p1.y - p0.y) * t;
        const s = this.samplePhotoAt(sx, sy, 24);
        if (s.valid) samples.push(s);
      }
    } else {
      const [tl, tr] = plane.corners;
      const horizonY = Math.min(rect.y + rect.height - 8, Math.max(rect.y + 8, Math.min(tl.y, tr.y) - 16));
      for (let i = 0; i < 12; i++) {
        const sx = rect.x + rect.width * (0.12 + 0.76 * ((i + 0.5) / 12));
        const s = this.samplePhotoAt(sx, horizonY, 24);
        if (s.valid) samples.push(s);
      }
    }
    if (!samples.length) return null;

    samples.sort((a, b) => a.luminance - b.luminance);
    const mid = samples.length >= 6 ? samples.slice(2, samples.length - 2) : samples;

    let r = 0, g = 0, b = 0;
    for (const s of mid) { r += s.r; g += s.g; b += s.b; }
    return rgbToHex(r / mid.length, g / mid.length, b / mid.length);
  }

  computeTokenAmbientColor({ canvasX, canvasY, plane, u, v, sceneConfig, timeSec = 0 }) {
    const cfg = sceneConfig?.ambientSampling;
    if (!cfg?.enabled) return [1.0, 1.0, 1.0];

    let photoR = 1, photoG = 1, photoB = 1;
    const photoStr = Math.min(1, Math.max(0, Number(cfg.photoSampleStrength) ?? 0.45));
    if (photoStr > 0.01) {
      const s = this.samplePhotoAt(canvasX, canvasY, Number(cfg.sampleRadius) || 18);
      if (s.valid) {
        // lift shadows so dark asphalt doesn't turn dudes into void demons
        const lift = 0.34;
        const scale = 1.05 - lift * 0.5;
        photoR = 1 + (lift + s.r * scale - 1) * photoStr;
        photoG = 1 + (lift + s.g * scale - 1) * photoStr;
        photoB = 1 + (lift + s.b * scale - 1) * photoStr;
      }
    }

    let lightR = 1, lightG = 1, lightB = 1;
    const lightStr = Math.min(1, Math.max(0, Number(cfg.foundryLightStrength) ?? 0.55));
    if (lightStr > 0.01) {
      const dark = Number(globalThis.canvas?.scene?.environment?.darknessLevel) || 0;
      let accR = 1 - dark * 0.58;
      let accG = 1 - dark * 0.55;
      let accB = 1 - dark * 0.42;

      for (const source of globalThis.canvas?.effects?.lightSources ?? []) {
        if (!source?.active) continue;
        const sx = source.x ?? source.data?.x;
        const sy = source.y ?? source.data?.y;
        const rad = Math.max(source.radius ?? 0, source.data?.dim ?? 0, source.data?.bright ?? 0);
        if (!rad || sx === undefined || sy === undefined) continue;
        const dist = Math.hypot(canvasX - sx, canvasY - sy);
        if (dist >= rad) continue;

        const contrib = Math.pow(1 - dist / rad, 1.5) * (0.45 + (source.data?.alpha ?? 0.5) * 0.85);
        const colHex = source.data?.color;
        const [cr, cg, cb] = hexToRgbArray(typeof colHex === "string" ? colHex : "#ffffff", [1, 1, 1]);
        accR += cr * contrib;
        accG += cg * contrib;
        accB += cb * contrib;
      }

      for (const source of globalThis.canvas?.effects?.darknessSources ?? []) {
        if (!source?.active) continue;
        const sx = source.x ?? source.data?.x;
        const sy = source.y ?? source.data?.y;
        const rad = Math.max(source.radius ?? 0, source.data?.dim ?? 0, source.data?.bright ?? 0);
        if (!rad || sx === undefined || sy === undefined) continue;
        const dist = Math.hypot(canvasX - sx, canvasY - sy);
        if (dist >= rad) continue;

        const darken = 1 - Math.pow(1 - dist / rad, 1.4) * 0.72;
        accR *= darken;
        accG *= darken;
        accB *= Math.min(1, darken * 1.06);
      }

      const planeLights = sceneConfig?.planeLights ?? [];
      for (let i = 0; i < planeLights.length; i++) {
        const pl = planeLights[i];
        if (!pl.enabled || !pl.affectTokens) continue;
        if (plane && pl.planeId && pl.planeId !== plane.id) continue;

        const distUV = Math.hypot((u ?? 0.5) - (Number(pl.u) ?? 0.5), (v ?? 0.5) - (Number(pl.v) ?? 0.5));
        const radUV = Math.max(0.03, Number(pl.radius) || 0.34);
        if (distUV >= radUV) continue;

        const flicker = evaluateLightFlicker(pl.flicker, timeSec, i * 2.37);
        const falloff = Math.pow(1 - distUV / radUV, Number(pl.falloff) || 1.8) * (Number(pl.intensity) || 0.85) * flicker;
        if (pl.isDarkness) {
          const darken = Math.max(0.18, 1 - falloff * 0.8);
          accR *= darken; accG *= darken; accB *= darken;
        } else {
          const [cr, cg, cb] = hexToRgbArray(pl.color ?? "#ffb454", [1, 0.75, 0.4]);
          accR += cr * falloff * 0.85;
          accG += cg * falloff * 0.85;
          accB += cb * falloff * 0.85;
        }
      }

      accR = Math.min(1.38, Math.max(0.18, accR));
      accG = Math.min(1.38, Math.max(0.18, accG));
      accB = Math.min(1.38, Math.max(0.22, accB));
      lightR = 1 + (accR - 1) * lightStr;
      lightG = 1 + (accG - 1) * lightStr;
      lightB = 1 + (accB - 1) * lightStr;
    }

    return [
      Math.min(1.4, Math.max(0.18, photoR * lightR)),
      Math.min(1.4, Math.max(0.18, photoG * lightG)),
      Math.min(1.4, Math.max(0.22, photoB * lightB))
    ];
  }

  destroy() {
    this._imageData = null;
    this._cachedSrc = null;
  }
}
