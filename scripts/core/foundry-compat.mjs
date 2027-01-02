export function getApplicationV2() {
  return globalThis.foundry?.applications?.api?.ApplicationV2 ?? class MockApplicationV2 {};
}

export function getHandlebarsApplicationMixin() {
  return globalThis.foundry?.applications?.api?.HandlebarsApplicationMixin ?? ((Base) => Base);
}

export function getDialogV2() {
  return globalThis.foundry?.applications?.api?.DialogV2 ?? null;
}

export function getFilePickerClass() {
  return globalThis.foundry?.applications?.apps?.FilePicker?.implementation
    ?? globalThis.foundry?.applications?.apps?.FilePicker
    ?? globalThis.FilePicker
    ?? null;
}

export async function loadTemplatesSafe(paths) {
  const fn = globalThis.foundry?.applications?.handlebars?.loadTemplates ?? globalThis.loadTemplates;
  return fn(paths);
}

export async function loadTextureSafe(src) {
  if (!src) return null;
  try {
    if (globalThis.foundry?.canvas?.loadTexture) return await globalThis.foundry.canvas.loadTexture(src);
    if (typeof globalThis.loadTexture === "function") return await globalThis.loadTexture(src);
    if (globalThis.PIXI?.Assets?.load) return await globalThis.PIXI.Assets.load(src);
    return globalThis.PIXI?.Texture?.from?.(src) ?? null;
  } catch (err) {
    console.warn(`[stagecraft-25d] Failed to load texture "${src}":`, err);
    return null;
  }
}

export function randomIdSafe(length = 12) {
  if (globalThis.foundry?.utils?.randomID) return globalThis.foundry.utils.randomID(length);
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < length; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

export function deepCloneSafe(obj) {
  if (globalThis.foundry?.utils?.deepClone) return globalThis.foundry.utils.deepClone(obj);
  return structuredClone(obj);
}

export function mergeObjectSafe(original, other, options = {}) {
  if (globalThis.foundry?.utils?.mergeObject) {
    return globalThis.foundry.utils.mergeObject(original, other, options);
  }
  return plainDeepMerge(original, other);
}

function plainDeepMerge(target, source) {
  if (!source || typeof source !== "object") return target;
  const out = Array.isArray(target) ? [...target] : { ...target };
  for (const [k, v] of Object.entries(source)) {
    const bothPlain = v && typeof v === "object" && !Array.isArray(v)
      && out[k] && typeof out[k] === "object" && !Array.isArray(out[k]);
    if (bothPlain) {
      out[k] = plainDeepMerge(out[k], v);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) => (item && typeof item === "object" ? plainDeepMerge({}, item) : item));
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function unwrapHtmlElement(html) {
  if (!html) return null;
  if (typeof HTMLElement !== "undefined") {
    if (html instanceof HTMLElement) return html;
    if (html[0] instanceof HTMLElement) return html[0];
  }
  return html[0] ?? html;
}

export function getTokenMesh(token) {
  return token?.mesh ?? token?.icon ?? null;
}

export function getSceneBackgroundSprite() {
  return globalThis.canvas?.primary?.background ?? null;
}

export function getSceneRect() {
  const rect = globalThis.canvas?.dimensions?.sceneRect;
  if (rect) return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  return {
    x: 0,
    y: 0,
    width: globalThis.canvas?.scene?.width ?? 1600,
    height: globalThis.canvas?.scene?.height ?? 900
  };
}

export function clientToCanvasCoords(clientX, clientY) {
  if (typeof globalThis.canvas?.canvasCoordinatesFromClient === "function") {
    return globalThis.canvas.canvasCoordinatesFromClient({ x: clientX, y: clientY });
  }
  const view = globalThis.canvas?.app?.view ?? (typeof document !== "undefined" ? document.getElementById("board") : null);
  const rect = view?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
  if (globalThis.canvas?.stage?.worldTransform && globalThis.PIXI?.Point) {
    const local = globalThis.canvas.stage.worldTransform.applyInverse(new PIXI.Point(clientX - rect.left, clientY - rect.top));
    return { x: local.x, y: local.y };
  }
  return { x: clientX - rect.left, y: clientY - rect.top };
}

export function getCanvasZoom() {
  return Math.max(0.15, Number(globalThis.canvas?.stage?.scale?.x) || 1);
}

export function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el.isContentEditable);
}

export async function ensureUploadDirectory(dirPath, source = "data") {
  const FP = getFilePickerClass();
  if (!FP) return;
  try {
    await FP.browse(source, dirPath);
  } catch {
    try {
      await FP.createDirectory(source, dirPath, {});
    } catch {
    }
  }
}

export async function uploadImageFile(file, dirPath, source = "data") {
  const FP = getFilePickerClass();
  if (!FP) throw new Error("Foundry FilePicker unavailable.");
  await ensureUploadDirectory(dirPath, source);
  const res = await FP.upload(source, dirPath, file, {}, { notify: false });
  return res?.path ?? null;
}

export function isTokenProne(token, tokenFlags = null) {
  if (tokenFlags?.forceProne) return true;
  const doc = token?.document;
  const actor = token?.actor;

  if (actor?.statuses instanceof Set) {
    for (const s of actor.statuses) {
      if (typeof s === "string" && /prone/i.test(s)) return true;
    }
  }

  if (typeof doc?.hasStatusEffect === "function") {
    const proneId = globalThis.CONFIG?.specialStatusEffects?.PRONE ?? "prone";
    try {
      if (doc.hasStatusEffect(proneId) || doc.hasStatusEffect("prone")) return true;
    } catch {
    }
  }

  for (const eff of actor?.effects ?? []) {
    if (eff.disabled) continue;
    if (eff.statuses instanceof Set) {
      for (const s of eff.statuses) {
        if (/prone/i.test(String(s))) return true;
      }
    }
    if (/prone/i.test(String(eff.name ?? eff.label ?? ""))) return true;
  }

  return false;
}
