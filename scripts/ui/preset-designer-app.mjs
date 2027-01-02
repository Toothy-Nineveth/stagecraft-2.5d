import { MODULE_ID, SETTING_ANIMATION_PRESETS } from "../core/constants.mjs";
import { deepCloneSafe, getApplicationV2, getHandlebarsApplicationMixin } from "../core/foundry-compat.mjs";
import {
  DEFAULT_ANIMATION_PRESETS,
  createBlankPreset,
  encodePresetShareCode,
  evaluateAnimationPreset,
  generateRandomPresets,
  getAnimationPresets,
  installPresetFromCode,
  refreshAnimationPresetCache,
  saveAnimationPresets
} from "../rendering/animation-presets.mjs";

const ApplicationV2 = getApplicationV2();
const HandlebarsApplicationMixin = getHandlebarsApplicationMixin();

let _activeController = null;

const CHANNEL_ROWS = [
  { key: "offsetY",  label: "Bounce Y", min: -80, max: 80, step: 1 },
  { key: "offsetX",  label: "Sway X",   min: -80, max: 80, step: 1 },
  { key: "rotation", label: "Tilt",     min: -1.5, max: 1.5, step: 0.02 },
  { key: "scaleX",   label: "Scale X",  min: -1.0, max: 1.0, step: 0.02 },
  { key: "scaleY",   label: "Scale Y",  min: -1.0, max: 1.0, step: 0.02 },
  { key: "alpha",    label: "Alpha",    min: -0.9, max: 0.9, step: 0.02 },
  { key: "flash",    label: "Flash",    min: 0, max: 1.0, step: 0.05 }
];

const WAVE_OPTIONS = [
  { value: "none", label: "Off" },
  { value: "sine", label: "Sine" },
  { value: "cos", label: "Flip / Cos" },
  { value: "triangle", label: "Triangle" },
  { value: "decay", label: "Decay" },
  { value: "pulse", label: "Pulse" }
];

const TRIGGER_OPTIONS = [
  { value: "idle", label: "Idle" },
  { value: "move", label: "Move" },
  { value: "damage", label: "Damage" },
  { value: "select", label: "Select" },
  { value: "spawn", label: "Spawn" },
  { value: "manual", label: "Manual" }
];

const EASING_OPTIONS = [
  { value: "linear", label: "Linear" },
  { value: "easeInOut", label: "Ease In-Out" },
  { value: "easeOutBack", label: "Back Pop" },
  { value: "bounce", label: "Bounce" },
  { value: "stepped", label: "Stepped" }
];

export class StagecraftPresetDesignerApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "stagecraft-25d-preset-designer",
    classes: ["stagecraft-app", "stagecraft-preset-designer"],
    window: {
      title: "Token Animation Presets",
      icon: "fa-solid fa-film",
      resizable: true,
      minimizable: true
    },
    position: { width: 520, height: 640 },
    actions: {
      selectPreset: StagecraftPresetDesignerApp._onSelectPreset,
      newPreset: StagecraftPresetDesignerApp._onNewPreset,
      duplicatePreset: StagecraftPresetDesignerApp._onDuplicatePreset,
      deletePreset: StagecraftPresetDesignerApp._onDeletePreset,
      resetDefaults: StagecraftPresetDesignerApp._onResetDefaults,
      replayPreview: StagecraftPresetDesignerApp._onReplayPreview,
      testOnToken: StagecraftPresetDesignerApp._onTestOnToken,
      copyCode: StagecraftPresetDesignerApp._onCopyCode,
      rollFiveCodes: StagecraftPresetDesignerApp._onRollFiveCodes,
      installCodes: StagecraftPresetDesignerApp._onInstallCodes
    }
  };

  static PARTS = {
    body: { template: "modules/stagecraft-25d/templates/preset-designer.hbs" }
  };

  constructor(options = {}) {
    super(options);
    this.selectedId = null;
    this.statusMessage = "";
    this.batchOutput = "";
    this._draft = null;
    this._previewCanvas = null;
    this._previewCtx = null;
    this._previewStartMs = 0;
    this._previewLastMs = 0;
    this._previewTrails = [];
    this._previewTrailCd = 0;
    this._rafId = null;
    this._renderAbort = null;
    this._saveTimer = null;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const presets = getAnimationPresets();
    if (!this.selectedId || !presets.some((p) => p.id === this.selectedId)) {
      this.selectedId = presets[0]?.id ?? null;
    }
    const active = presets.find((p) => p.id === this.selectedId) ?? presets[0] ?? createBlankPreset();
    this._draft = deepCloneSafe(active);

    const shareCode = encodePresetShareCode(active, { includeName: true });
    const channels = CHANNEL_ROWS.map((row) => {
      const ch = active.channels?.[row.key] ?? { wave: "none", amp: 0, freq: 1, phase: 0 };
      return {
        ...row,
        wave: ch.wave,
        amp: ch.amp,
        freq: ch.freq,
        waves: WAVE_OPTIONS.map((w) => ({ ...w, selected: w.value === ch.wave }))
      };
    });

    return {
      ...context,
      presets: presets.map((p) => ({ id: p.id, name: p.name, trigger: p.trigger, selected: p.id === active.id })),
      active,
      canDelete: presets.length > 1,
      shareCode,
      batchOutput: this.batchOutput,
      statusMessage: this.statusMessage,
      triggers: TRIGGER_OPTIONS.map((t) => ({ ...t, selected: t.value === active.trigger })),
      easings: EASING_OPTIONS.map((e) => ({ ...e, selected: e.value === active.easing })),
      channels
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const root = this.element;
    if (!root) return;

    this._renderAbort?.abort();
    this._renderAbort = new AbortController();
    const { signal } = this._renderAbort;

    this._previewCanvas = root.querySelector(".stagecraft-preset-preview");
    this._previewCtx = this._previewCanvas?.getContext("2d") ?? null;
    this._previewStartMs = performance.now();
    this._previewLastMs = this._previewStartMs;
    this._previewTrails = [];
    this._previewTrailCd = 0;

    root.addEventListener("input", (ev) => this._onFieldChange(ev, true), { signal });
    root.addEventListener("change", (ev) => this._onFieldChange(ev, false), { signal });

    this._startPreviewLoop();
  }

  async _onClose(options) {
    this._renderAbort?.abort();
    this._renderAbort = null;
    clearTimeout(this._saveTimer);
    this._stopPreviewLoop();
    return super._onClose(options);
  }

  _onFieldChange(event, isLive) {
    const el = event.target;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;
    if (!this._draft) return;

    let mutated = false;
    if (el.dataset.presetProp) {
      const prop = el.dataset.presetProp;
      if (el.type === "checkbox") this._draft[prop] = Boolean(el.checked);
      else if (el.type === "number" || el.type === "range") this._draft[prop] = Number(el.value) || 0;
      else this._draft[prop] = el.value;
      mutated = true;
    } else if (el.dataset.fxProp) {
      this._draft.fx = this._draft.fx || { swayAmp: 0, swaySpeed: 1, trailStrength: 0, trailColor: "#111026" };
      this._draft.fx[el.dataset.fxProp] = (el.type === "number" || el.type === "range")
        ? (Number(el.value) || 0)
        : el.value;
      mutated = true;
    } else if (el.dataset.chKey && el.dataset.chProp) {
      const ch = this._draft.channels[el.dataset.chKey];
      if (ch) {
        ch[el.dataset.chProp] = el.type === "number" ? (Number(el.value) || 0) : el.value;
        mutated = true;
      }
    }

    if (!mutated) return;

    this._previewStartMs = performance.now();
    const codeBox = this.element?.querySelector('[data-share-code="true"]');
    if (codeBox) {
      try {
        codeBox.value = encodePresetShareCode(this._draft, { includeName: true });
      } catch {
      }
    }

    clearTimeout(this._saveTimer);
    const commit = async () => {
      const list = getAnimationPresets().map((p) => (p.id === this._draft.id ? deepCloneSafe(this._draft) : p));
      await saveAnimationPresets(list);
      if (!isLive && this.rendered) this.render();
    };
    if (isLive) this._saveTimer = setTimeout(commit, 220);
    else commit();
  }

  _startPreviewLoop() {
    this._stopPreviewLoop();
    const tick = (now) => {
      this._drawPreview(now);
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  _stopPreviewLoop() {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  _drawPreviewStandee(ctx, { x, y, rot, sx, sy, cardW, cardH, dpr, swayAmp, swaySpeed, timeSec, flash, silhouetteColor = null, alpha = 1 }) {
    const segs = 10;
    const halfW = cardW * 0.5 + 3 * dpr;
    const fullH = cardH + 6 * dpr;
    const spd = Math.max(0.15, swaySpeed || 1);
    const bendAt = (t) => {
      if (Math.abs(swayAmp) <= 0.05) return 0;
      const normY = 1 - t;
      const pin = Math.pow(Math.max(0.0001, t), 1.65);
      const wave = Math.sin(timeSec * spd * Math.PI * 2 + normY * 3.2) * 0.72
        + Math.sin(timeSec * spd * 11.3 - normY * 5.0) * 0.28;
      return wave * swayAmp * 0.55 * pin * dpr;
    };

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.scale(sx, sy);

    ctx.beginPath();
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const bx = bendAt(t);
      const px = -halfW + bx;
      const py = 3 * dpr - t * fullH;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    for (let i = segs; i >= 0; i--) {
      const t = i / segs;
      const bx = bendAt(t);
      ctx.lineTo(halfW + bx, 3 * dpr - t * fullH);
    }
    ctx.closePath();

    if (silhouetteColor) {
      ctx.fillStyle = silhouetteColor;
      ctx.fill();
      ctx.restore();
      return;
    }

    ctx.fillStyle = flash > 0.05 ? "#fecaca" : "#f7f3e8";
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 2 * dpr;
    ctx.fill();
    ctx.stroke();

    const headBend = bendAt(0.72);
    ctx.fillStyle = flash > 0.2 ? "#ef4444" : "#38bdf8";
    ctx.beginPath();
    ctx.arc(headBend, -cardH * 0.72, 9 * dpr, 0, Math.PI * 2);
    ctx.fill();

    const bodyBend = bendAt(0.32);
    ctx.fillStyle = flash > 0.2 ? "#f87171" : "#1d4ed8";
    ctx.beginPath();
    ctx.roundRect?.(-11 * dpr + bodyBend, -cardH * 0.52, 22 * dpr, cardH * 0.46, 5 * dpr)
      ?? ctx.rect(-11 * dpr + bodyBend, -cardH * 0.52, 22 * dpr, cardH * 0.46);
    ctx.fill();
    ctx.restore();
  }

  _drawPreview(nowMs) {
    const c = this._previewCanvas;
    const ctx = this._previewCtx;
    if (!c || !ctx || !this._draft) return;

    const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - (this._previewLastMs || nowMs)) / 1000));
    this._previewLastMs = nowMs;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = c.getBoundingClientRect();
    const tw = Math.max(180, Math.round(rect.width * dpr));
    const th = Math.max(100, Math.round(rect.height * dpr));
    if (c.width !== tw || c.height !== th) { c.width = tw; c.height = th; }

    ctx.fillStyle = "#0b1120";
    ctx.fillRect(0, 0, c.width, c.height);

    // Subtle perspective floor grid behind the standee preview.
    const floorY = c.height * 0.78;
    ctx.strokeStyle = "rgba(56, 189, 248, 0.18)";
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(0, floorY);
    ctx.lineTo(c.width, floorY);
    for (let i = -3; i <= 3; i++) {
      ctx.moveTo(c.width * 0.5 + i * 24 * dpr, floorY - 22 * dpr);
      ctx.lineTo(c.width * 0.5 + i * 56 * dpr, c.height);
    }
    ctx.stroke();

    let elapsedSec = (nowMs - this._previewStartMs) / 1000;
    const durSec = Math.max(0.15, (Number(this._draft.durationMs) || 1000) / 1000);
    // Auto-repeat one-shot previews after a short pause so designers can judge timing continuously.
    if (!this._draft.loop && elapsedSec > durSec + 0.55) {
      this._previewStartMs = nowMs;
      elapsedSec = 0;
    }

    const pose = evaluateAnimationPreset(this._draft, elapsedSec);
    const timeSec = nowMs / 1000;
    const cx = c.width * 0.5 + pose.offsetX * dpr;
    const cy = floorY - pose.offsetY * dpr;
    const cardW = 36 * dpr;
    const cardH = 56 * dpr;

    const liftRatio = Math.max(0, pose.offsetY) / 40;
    const shadowScale = 1 / (1 + liftRatio * 0.5);
    ctx.save();
    ctx.fillStyle = `rgba(2, 6, 23, ${(0.55 * shadowScale * pose.alphaMul).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(c.width * 0.5 + pose.offsetX * dpr * 0.85, floorY + 2 * dpr, 22 * dpr * shadowScale, 6 * dpr * shadowScale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (pose.trailStrength > 0.02 && !pose.finished) {
      this._previewTrailCd -= dtSec;
      if (this._previewTrailCd <= 0) {
        this._previewTrailCd = 0.085;
        const side = Math.sin(timeSec * 5.2) >= 0 ? 1 : -1;
        this._previewTrails.push({
          x: cx,
          y: cy,
          rot: pose.rotation,
          sx: pose.scaleX,
          sy: pose.scaleY,
          swayAmp: pose.swayAmp,
          swaySpeed: pose.swaySpeed,
          timeSec,
          vx: side * (22 + 12 * pose.trailStrength) * dpr,
          vy: -10 * dpr,
          age: 0,
          life: 0.4,
          baseAlpha: Math.min(0.82, pose.trailStrength * 0.72) * pose.alphaMul,
          color: pose.trailColor || "#111026"
        });
        if (this._previewTrails.length > 8) this._previewTrails.shift();
      }
    }

    for (let i = this._previewTrails.length - 1; i >= 0; i--) {
      const tr = this._previewTrails[i];
      tr.age += dtSec;
      if (tr.age >= tr.life) {
        this._previewTrails.splice(i, 1);
        continue;
      }
      tr.x += tr.vx * dtSec;
      tr.y += tr.vy * dtSec;
      const t = tr.age / tr.life;
      const grow = 1 + t * 0.07;
      this._drawPreviewStandee(ctx, {
        x: tr.x,
        y: tr.y,
        rot: tr.rot,
        sx: tr.sx * grow,
        sy: tr.sy * grow,
        cardW,
        cardH,
        dpr,
        swayAmp: tr.swayAmp,
        swaySpeed: tr.swaySpeed,
        timeSec: tr.timeSec,
        flash: 0,
        silhouetteColor: tr.color,
        alpha: tr.baseAlpha * (1 - t) * (1 - t)
      });
    }

    this._drawPreviewStandee(ctx, {
      x: cx,
      y: cy,
      rot: pose.rotation,
      sx: pose.scaleX,
      sy: pose.scaleY,
      cardW,
      cardH,
      dpr,
      swayAmp: pose.swayAmp,
      swaySpeed: pose.swaySpeed,
      timeSec,
      flash: pose.flash,
      alpha: pose.alphaMul
    });
  }

  _setStatus(msg) {
    this.statusMessage = msg;
    const statusEl = this.element?.querySelector('[role="status"]');
    if (statusEl) statusEl.textContent = msg;
  }

  static _onSelectPreset(_ev, target) {
    this.selectedId = target.dataset.presetId;
    this.render();
  }

  static async _onNewPreset() {
    const created = createBlankPreset({ name: `Preset ${getAnimationPresets().length + 1}` });
    const list = [...getAnimationPresets(), created];
    await saveAnimationPresets(list);
    this.selectedId = created.id;
    this.statusMessage = `Created "${created.name}".`;
    this.render();
  }

  static async _onDuplicatePreset() {
    if (!this._draft) return;
    const dup = createBlankPreset({ ...deepCloneSafe(this._draft), id: undefined, name: `${this._draft.name} Copy` });
    await saveAnimationPresets([...getAnimationPresets(), dup]);
    this.selectedId = dup.id;
    this.statusMessage = `Duplicated "${dup.name}".`;
    this.render();
  }

  static async _onDeletePreset() {
    const list = getAnimationPresets();
    if (list.length <= 1) return;
    const filtered = list.filter((p) => p.id !== this.selectedId);
    await saveAnimationPresets(filtered);
    this.selectedId = filtered[0]?.id ?? null;
    this.statusMessage = "Deleted preset.";
    this.render();
  }

  static async _onResetDefaults() {
    await saveAnimationPresets(DEFAULT_ANIMATION_PRESETS);
    this.selectedId = DEFAULT_ANIMATION_PRESETS[0].id;
    this.statusMessage = "Restored default presets.";
    this.render();
  }

  static _onReplayPreview() {
    this._previewStartMs = performance.now();
    this._previewTrails = [];
    this._previewTrailCd = 0;
  }

  static _onTestOnToken() {
    const tok = canvas?.tokens?.controlled?.[0];
    if (!tok) return this._setStatus("Select a token on the canvas first.");
    const cutout = _activeController?.stageRenderer?.getCutout(tok.id);
    if (!cutout || !this._draft) return this._setStatus("Enable 2.5D on the active scene first.");
    cutout.playAnimationPreset(this._draft);
    this._setStatus(`Playing "${this._draft.name}" on ${tok.name}.`);
  }

  static async _onCopyCode() {
    if (!this._draft) return;
    const code = encodePresetShareCode(this._draft, { includeName: true });
    try {
      await navigator.clipboard.writeText(code);
      this._setStatus(`Copied code: ${code}`);
    } catch {
      this._setStatus("Copy failed — select the code field manually.");
    }
  }

  static async _onRollFiveCodes() {
    const generated = generateRandomPresets(5);
    const existing = getAnimationPresets();
    await saveAnimationPresets([...existing, ...generated.map((g) => g.preset)]);
    this.selectedId = generated[0].preset.id;
    this.batchOutput = generated.map((g) => `${g.preset.name} (${g.preset.trigger}): ${g.code}`).join("\n");
    try {
      await navigator.clipboard.writeText(this.batchOutput);
      this.statusMessage = "Generated 5 random presets & copied Patreon codes!";
    } catch {
      this.statusMessage = "Generated 5 random presets — copy codes below.";
    }
    this.render();
  }

  static async _onInstallCodes() {
    const box = this.element?.querySelector('[data-install-input="true"]');
    const raw = box?.value ?? "";
    const res = await installPresetFromCode(raw);
    if (!res.ok) {
      this._setStatus(res.error);
      return;
    }
    this.selectedId = res.presets[0]?.id ?? this.selectedId;
    this.statusMessage = `Installed ${res.presets.length} preset${res.presets.length === 1 ? "" : "s"}: ${res.presets.map((p) => p.name).join(", ")}`;
    this.render();
  }
}

export function registerModuleSettings(controller) {
  _activeController = controller;
  if (!globalThis.game?.settings?.register) return;

  game.settings.register(MODULE_ID, SETTING_ANIMATION_PRESETS, {
    name: "Token Animation Presets",
    scope: "world",
    config: false,
    type: Array,
    default: deepCloneSafe(DEFAULT_ANIMATION_PRESETS),
    onChange: () => refreshAnimationPresetCache()
  });

  if (typeof game.settings.registerMenu === "function") {
    game.settings.registerMenu(MODULE_ID, "presetDesigner", {
      name: "Token Animation Presets",
      label: "Open Preset Designer",
      hint: "Design token animations, generate Patreon share codes (SC25-...), or paste codes to install.",
      icon: "fa-solid fa-film",
      type: StagecraftPresetDesignerApp,
      restricted: true
    });
  }
}
