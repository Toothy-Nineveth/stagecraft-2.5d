// desktop image drop onto #board -> photo floor, occlusion png, or instant cutout actor

import { DEFAULT_UPLOAD_FOLDER, EDITOR_MODES, MODULE_ID } from "../core/constants.mjs";
import {
  createDefaultOcclusionMask,
  createDefaultPlane,
  getSceneConfig,
  saveSceneConfig
} from "../core/scene-data.mjs";
import { getDialogV2, getSceneRect, uploadImageFile } from "../core/foundry-compat.mjs";
import { compilePlanes, resolveTokenPlane } from "../math/plane-solver.mjs";

const IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp|gif|avif|svg\+xml)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|svg)$/i;

function isImageFile(file) {
  return Boolean(file && (IMAGE_MIME_RE.test(file.type || "") || IMAGE_EXT_RE.test(file.name || "")));
}

function clientToCanvasPoint(clientX, clientY) {
  if (typeof canvas?.canvasCoordinatesFromClient === "function") {
    return canvas.canvasCoordinatesFromClient({ x: clientX, y: clientY });
  }
  if (canvas?.stage?.worldTransform) {
    const rect = canvas.app?.view?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    const local = canvas.stage.worldTransform.applyInverse(new PIXI.Point(clientX - rect.left, clientY - rect.top));
    return { x: local.x, y: local.y };
  }
  const sr = getSceneRect();
  return { x: sr.x + sr.width * 0.5, y: sr.y + sr.height * 0.5 };
}

function measureImageDimensions(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || 1024, height: img.naturalHeight || 768 });
    img.onerror = () => resolve({ width: 1024, height: 768 });
    img.src = src;
  });
}

function getDefaultActorType() {
  // grab whatever actor type the active rpg system actually supports
  const types = game?.system?.documentTypes?.Actor;
  const list = Array.isArray(types) ? types : (types && typeof types === "object" ? Object.keys(types) : []);
  if (list.includes("npc")) return "npc";
  if (list.includes("character")) return "character";
  return list[0] ?? "base";
}

function stripExtension(filename) {
  return String(filename || "Cutout").split(/[\\/]/).pop().replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim() || "Cutout";
}

function findTokenAtCanvasPoint(pt) {
  if (!canvas?.tokens?.placeables || !pt) return null;
  for (const tok of canvas.tokens.placeables) {
    if (!tok.visible) continue;
    if (typeof tok.hitArea?.contains === "function") {
      if (tok.hitArea.contains(pt.x - tok.x, pt.y - tok.y)) return tok;
    } else if (pt.x >= tok.x && pt.x <= tok.x + (tok.w || 100) && pt.y >= tok.y && pt.y <= tok.y + (tok.h || 100)) {
      return tok;
    }
  }
  return null;
}

async function promptDropIntent(imagePath, displayName, targetToken = null) {
  const DialogV2 = getDialogV2();
  const safePath = String(imagePath).replaceAll('"', "&quot;");
  const safeName = String(displayName).replaceAll("<", "&lt;").replaceAll(">", "&gt;");

  const content = `
    <div class="stagecraft-drop-dialog">
      <div class="stagecraft-drop-preview">
        <img src="${safePath}" alt="${safeName}">
        <div class="stagecraft-drop-meta"><strong>${safeName}</strong></div>
      </div>
    </div>
  `;

  if (!DialogV2) return targetToken ? "assign-token" : "background";

  const buttons = [];
  if (targetToken) {
    buttons.push({
      action: "assign-token",
      label: `Assign to ${targetToken.name}`,
      icon: "fa-solid fa-user-check",
      default: true
    });
  }
  buttons.push(
    { action: "background", label: "Photo + Floor", icon: "fa-solid fa-panorama", default: !targetToken },
    { action: "occlusion", label: "Depth Mask PNG", icon: "fa-solid fa-layer-group" },
    { action: "token", label: "New Cutout Actor", icon: "fa-solid fa-person-walking" }
  );

  return DialogV2.wait({
    window: { title: "Drop Image", icon: "fa-solid fa-wand-magic-sparkles" },
    content,
    buttons,
    rejectClose: false
  });
}

export class StageDragDropHandler {
  constructor(controller) {
    this.controller = controller;
    this._boardEl = null;
    this._bannerEl = null;
    this._onDragOver = this._handleDragOver.bind(this);
    this._onDragLeave = this._handleDragLeave.bind(this);
    this._onDrop = this._handleDrop.bind(this);
  }

  attach() {
    this.detach();
    const board = (typeof document !== "undefined" ? document.getElementById("board") : null) ?? canvas?.app?.view;
    if (!board) return;
    this._boardEl = board;
    board.addEventListener("dragover", this._onDragOver);
    board.addEventListener("dragleave", this._onDragLeave);
    board.addEventListener("drop", this._onDrop);
  }

  detach() {
    this._hideBanner();
    if (!this._boardEl) return;
    this._boardEl.removeEventListener("dragover", this._onDragOver);
    this._boardEl.removeEventListener("dragleave", this._onDragLeave);
    this._boardEl.removeEventListener("drop", this._onDrop);
    this._boardEl = null;
  }

  _showBanner() {
    if (this._bannerEl || typeof document === "undefined") return;
    const banner = document.createElement("div");
    banner.className = "stagecraft-drop-banner";
    banner.setAttribute("role", "status");
    banner.innerHTML = `<i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i><span>Drop image onto 2.5D stage</span>`;
    document.body.appendChild(banner);
    this._bannerEl = banner;
  }

  _hideBanner() {
    if (this._bannerEl) { this._bannerEl.remove(); this._bannerEl = null; }
  }

  _handleDragOver(event) {
    if (!game?.user?.isGM || !canvas?.scene) return;
    for (const item of event.dataTransfer?.items ?? []) {
      if (item.kind === "file" && (!item.type || IMAGE_MIME_RE.test(item.type))) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        this._showBanner();
        return;
      }
    }
  }

  _handleDragLeave(event) {
    if (event.relatedTarget === null || event.target === this._boardEl) this._hideBanner();
  }

  async _handleDrop(event) {
    this._hideBanner();
    if (!game?.user?.isGM || !canvas?.scene) return;
    const files = Array.from(event.dataTransfer?.files ?? []).filter(isImageFile);
    if (!files.length) return;

    event.preventDefault();
    event.stopPropagation();

    const file = files[0];
    const dropPoint = clientToCanvasPoint(event.clientX, event.clientY);

    let uploadedPath = null;
    try {
      uploadedPath = await uploadImageFile(file, DEFAULT_UPLOAD_FOLDER, "data");
    } catch (err) {
      console.error("[stagecraft-25d] upload ate shit:", err);
      ui?.notifications?.error(`Upload failed: ${err?.message ?? err}`);
      return;
    }

    if (uploadedPath) await this.handleImageAction(uploadedPath, stripExtension(file.name), dropPoint);
  }

  async handleImageAction(imagePath, name, dropPoint, forcedAction = null) {
    const scene = canvas?.scene;
    if (!scene) return;

    const targetToken = forcedAction ? null : findTokenAtCanvasPoint(dropPoint);
    const action = forcedAction ?? (await promptDropIntent(imagePath, name, targetToken));
    if (!action) return;

    if (action === "assign-token" && targetToken) {
      await targetToken.document.setFlag(MODULE_ID, "standeeImage", imagePath);
      if (targetToken.actor?.prototypeToken) {
        await targetToken.actor.update({ [`prototypeToken.flags.${MODULE_ID}.standeeImage`]: imagePath });
      }
      return;
    }

    const dims = await measureImageDimensions(imagePath);
    if (action === "background") await this.applyAsPhotoScene(imagePath, dims);
    else if (action === "occlusion") await this.addAsOcclusionCutout(imagePath, name, dims, dropPoint);
    else if (action === "token") await this.spawnAsCutoutActor(imagePath, name, dropPoint);
  }

  async applyAsPhotoScene(imagePath, dims = null) {
    const scene = canvas?.scene;
    if (!scene) return;
    const size = dims ?? (await measureImageDimensions(imagePath));

    await scene.update({
      "background.src": imagePath,
      width: Math.max(800, Math.min(4096, size.width)),
      height: Math.max(450, Math.min(4096, size.height)),
      padding: 0.05
    });

    const rect = getSceneRect();
    const config = getSceneConfig(scene);
    config.enabled = true;
    config.planes[0] = createDefaultPlane(rect, {
      id: config.planes[0]?.id ?? "plane-main",
      name: config.planes[0]?.name ?? "Main Floor"
    });
    await saveSceneConfig(config, scene);
    this.controller.setEditorMode(EDITOR_MODES.PLANE);
  }

  async addAsOcclusionCutout(imagePath, name, dims, dropPoint) {
    const scene = canvas?.scene;
    if (!scene) return;

    const config = getSceneConfig(scene);
    config.enabled = true;
    const match = resolveTokenPlane(dropPoint.x, dropPoint.y, 0, compilePlanes(config, canvas?.grid?.size || 100));

    const maxDim = Math.min(520, (canvas?.dimensions?.sceneWidth || 1600) * 0.35);
    const scale = Math.min(1, maxDim / Math.max(dims.width, dims.height));
    const w = Math.round(dims.width * scale);
    const h = Math.round(dims.height * scale);

    const mask = createDefaultOcclusionMask({
      name: name || "Cutout",
      mode: "cutout",
      planeId: match?.planeId ?? config.planes[0]?.id ?? "",
      imageSrc: imagePath,
      depthY: Math.round(dropPoint.y),
      depthV: match ? match.v : 0.65,
      bounds: { x: Math.round(dropPoint.x - w * 0.5), y: Math.round(dropPoint.y - h), width: w, height: h }
    });

    config.occlusionMasks.push(mask);
    await saveSceneConfig(config, scene);
    this.controller.setEditorMode(EDITOR_MODES.MASK_EDIT, mask.id);
  }

  async spawnAsCutoutActor(imagePath, name, dropPoint) {
    const scene = canvas?.scene;
    if (!scene) return;

    const actor = await Actor.create({
      name: name || "Cutout",
      type: getDefaultActorType(),
      img: imagePath,
      prototypeToken: {
        name: name || "Cutout",
        texture: { src: imagePath },
        flags: { [MODULE_ID]: { standeeImage: imagePath } }
      }
    });
    if (!actor) return;

    const grid = canvas?.grid?.size || 100;
    const tokenData = await actor.getTokenDocument({
      x: Math.round(dropPoint.x - grid * 0.5),
      y: Math.round(dropPoint.y - grid * 0.5)
    });
    await scene.createEmbeddedDocuments("Token", [tokenData.toObject()]);
  }
}
