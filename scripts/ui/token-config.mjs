import { MODULE_ID } from "../core/constants.mjs";
import { getTokenFlags } from "../core/scene-data.mjs";
import { getFilePickerClass, unwrapHtmlElement } from "../core/foundry-compat.mjs";
import { getAnimationPresets } from "../rendering/animation-presets.mjs";

function escapeAttr(val) {
  return String(val ?? "").replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildFilePickerMarkup(name, id, value, placeholder) {
  const n = escapeAttr(name), i = escapeAttr(id), v = escapeAttr(value), p = escapeAttr(placeholder);
  if (typeof customElements !== "undefined" && customElements.get("file-picker")) {
    return `<file-picker id="${i}" name="${n}" type="imagevideo" value="${v}" placeholder="${p}"></file-picker>`;
  }
  return `
    <div class="stagecraft-fp-fallback">
      <input type="text" id="${i}" name="${n}" value="${v}" placeholder="${p}" autocomplete="off" spellcheck="false">
      <button type="button" class="stagecraft-fp-browse" data-target-input="${i}" aria-label="Browse">
        <i class="fa-solid fa-file-import" aria-hidden="true"></i>
      </button>
    </div>
  `;
}

function renderTokenConfigMarkup(f, uid) {
  const frontPrev = f.standeeImage ? `<img src="${escapeAttr(f.standeeImage)}" alt="Front">` : `<span class="stagecraft-thumb-empty">Token Art</span>`;
  const backPrev = f.backImage ? `<img src="${escapeAttr(f.backImage)}" alt="Back">` : `<span class="stagecraft-thumb-empty">—</span>`;
  const sel = (curr, exp) => (String(curr) === String(exp) ? "selected" : "");
  const chk = (val) => (val ? "checked" : "");
  const presets = getAnimationPresets();
  const buildPresetOpts = (currentVal) =>
    `<option value="">None</option>`
    + presets.map((p) => `<option value="${escapeAttr(p.id)}" ${sel(currentVal, p.id)}>${escapeAttr(p.name)}</option>`).join("");

  return `
    <fieldset class="stagecraft-token-fieldset" data-stagecraft-injected="true">
      <legend><i class="fa-solid fa-cube" aria-hidden="true"></i> 2.5D Cutout</legend>

      <div class="stagecraft-token-previews">
        <figure class="stagecraft-thumb-card">
          <div class="stagecraft-thumb-frame" data-preview="front">${frontPrev}</div>
          <figcaption>Front</figcaption>
        </figure>
        <figure class="stagecraft-thumb-card">
          <div class="stagecraft-thumb-frame" data-preview="back">${backPrev}</div>
          <figcaption>Back</figcaption>
        </figure>
      </div>

      <div class="form-group">
        <label for="${uid}-standee">Front Image</label>
        <div class="form-fields">
          ${buildFilePickerMarkup(`flags.${MODULE_ID}.standeeImage`, `${uid}-standee`, f.standeeImage, "Cutout PNG/WebP...")}
        </div>
      </div>

      <div class="form-group">
        <label for="${uid}-back">Back Image</label>
        <div class="form-fields">
          ${buildFilePickerMarkup(`flags.${MODULE_ID}.backImage`, `${uid}-back`, f.backImage, "Optional back view...")}
        </div>
      </div>

      <div class="stagecraft-grid-2">
        <div class="stagecraft-slider-line">
          <label for="${uid}-scale">Scale</label>
          <input type="range" id="${uid}-scale" name="flags.${MODULE_ID}.scaleMultiplier" min="0.25" max="3.0" step="0.05" value="${Number(f.scaleMultiplier) || 1.0}">
          <output class="stagecraft-range-val" for="${uid}-scale">${(Number(f.scaleMultiplier) || 1.0).toFixed(2)}×</output>
        </div>
        <div class="stagecraft-slider-line">
          <label for="${uid}-foot">Feet</label>
          <input type="range" id="${uid}-foot" name="flags.${MODULE_ID}.footOffsetY" min="0.50" max="1.00" step="0.01" value="${Number(f.footOffsetY) || 0.96}">
          <output class="stagecraft-range-val" for="${uid}-foot">${Math.round((Number(f.footOffsetY) || 0.96) * 100)}%</output>
        </div>
      </div>

      <details class="stagecraft-fold">
        <summary><span>FX &amp; Overrides</span></summary>
        <div class="stagecraft-fold-body">
          <div class="stagecraft-grid-2">
            <label class="stagecraft-mini-field">
              <span>Faces</span>
              <select id="${uid}-facing" name="flags.${MODULE_ID}.defaultFacing">
                <option value="right" ${sel(f.defaultFacing, "right")}>Right</option>
                <option value="left" ${sel(f.defaultFacing, "left")}>Left</option>
              </select>
            </label>
            <label class="stagecraft-mini-field">
              <span>Fade</span>
              <select id="${uid}-fade" name="flags.${MODULE_ID}.fadeAnimation">
                <option value="auto" ${sel(f.fadeAnimation, "auto")}>Fade</option>
                <option value="slide" ${sel(f.fadeAnimation, "slide")}>Drop</option>
                <option value="none" ${sel(f.fadeAnimation, "none")}>None</option>
              </select>
            </label>
            <label class="stagecraft-mini-field">
              <span>Border</span>
              <select id="${uid}-border" name="flags.${MODULE_ID}.paperBorder">
                <option value="inherit" ${sel(f.paperBorder, "inherit")}>Default</option>
                <option value="on" ${sel(f.paperBorder, "on")}>On</option>
                <option value="off" ${sel(f.paperBorder, "off")}>Off</option>
              </select>
            </label>
            <label class="stagecraft-mini-field">
              <span>Boil Lines</span>
              <select id="${uid}-boil" name="flags.${MODULE_ID}.boilLines">
                <option value="inherit" ${sel(f.boilLines, "inherit")}>Default</option>
                <option value="on" ${sel(f.boilLines, "on")}>On</option>
                <option value="off" ${sel(f.boilLines, "off")}>Off</option>
              </select>
            </label>
            <label class="stagecraft-mini-field">
              <span>Idle Anim</span>
              <select id="${uid}-idle-preset" name="flags.${MODULE_ID}.idlePreset">${buildPresetOpts(f.idlePreset)}</select>
            </label>
            <label class="stagecraft-mini-field">
              <span>Move Anim</span>
              <select id="${uid}-move-preset" name="flags.${MODULE_ID}.movePreset">${buildPresetOpts(f.movePreset)}</select>
            </label>
            <label class="stagecraft-mini-field">
              <span>Hit Anim</span>
              <select id="${uid}-dmg-preset" name="flags.${MODULE_ID}.damagePreset">${buildPresetOpts(f.damagePreset)}</select>
            </label>
            <label class="stagecraft-mini-field">
              <span>Select Anim</span>
              <select id="${uid}-sel-preset" name="flags.${MODULE_ID}.selectPreset">${buildPresetOpts(f.selectPreset)}</select>
            </label>
          </div>

          <div class="stagecraft-row-inline">
            <label class="stagecraft-check-pill">
              <input type="checkbox" id="${uid}-float" name="flags.${MODULE_ID}.floatEnabled" ${chk(f.floatEnabled)}>
              <span>Float</span>
            </label>
            <input type="number" name="flags.${MODULE_ID}.floatAmplitude" min="2" max="60" value="${Number(f.floatAmplitude) || 10}" class="stagecraft-mini-num" title="Float height px">
            <input type="number" name="flags.${MODULE_ID}.floatSpeed" min="0.2" max="5" step="0.1" value="${Number(f.floatSpeed) || 1.4}" class="stagecraft-mini-num" title="Float speed Hz">
            <input type="color" name="flags.${MODULE_ID}.paperBorderColor" value="${escapeAttr(f.paperBorderColor || "#f7f3e8")}" title="Border color">
          </div>

          <div class="stagecraft-toggle-grid">
            <label class="stagecraft-check-pill"><input type="checkbox" name="flags.${MODULE_ID}.castShadow" ${chk(f.castShadow !== false)}><span>Shadow</span></label>
            <label class="stagecraft-check-pill"><input type="checkbox" name="flags.${MODULE_ID}.castReflection" ${chk(f.castReflection !== false)}><span>Reflect</span></label>
            <label class="stagecraft-check-pill"><input type="checkbox" name="flags.${MODULE_ID}.forceProne" ${chk(f.forceProne)}><span>Prone</span></label>
          </div>
        </div>
      </details>
    </fieldset>
  `;
}

function wireInjectedFieldset(fieldset) {
  const frontEl = fieldset.querySelector(`[name="flags.${MODULE_ID}.standeeImage"]`);
  const backEl = fieldset.querySelector(`[name="flags.${MODULE_ID}.backImage"]`);
  const frontBox = fieldset.querySelector('[data-preview="front"]');
  const backBox = fieldset.querySelector('[data-preview="back"]');

  const updatePreview = (el, box, empty) => {
    if (!el || !box) return;
    const val = (el.value ?? el.querySelector?.("input")?.value ?? "").trim();
    box.innerHTML = val ? `<img src="${escapeAttr(val)}" alt="Preview">` : `<span class="stagecraft-thumb-empty">${empty}</span>`;
  };

  frontEl?.addEventListener("change", () => updatePreview(frontEl, frontBox, "Token Art"));
  backEl?.addEventListener("change", () => updatePreview(backEl, backBox, "—"));

  for (const r of fieldset.querySelectorAll('input[type="range"]')) {
    const out = fieldset.querySelector(`output[for="${r.id}"]`);
    const sync = () => {
      r.style.setProperty("--attr-min", r.min || "0");
      r.style.setProperty("--attr-max", r.max || "100");
      r.style.setProperty("--control-value", r.value);
      if (out) out.textContent = r.id.endsWith("-foot") ? `${Math.round(Number(r.value) * 100)}%` : `${Number(r.value).toFixed(2)}×`;
    };
    sync();
    r.addEventListener("input", sync);
  }

  for (const btn of fieldset.querySelectorAll(".stagecraft-fp-browse")) {
    btn.addEventListener("click", () => {
      const input = fieldset.querySelector(`#${CSS.escape(btn.dataset.targetInput)}`);
      const FP = getFilePickerClass();
      if (!FP || !input) return;
      new FP({
        type: "imagevideo",
        current: input.value || "",
        callback: (path) => {
          input.value = path;
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }).browse();
    });
  }
}

function injectIntoTokenSheet(app, html) {
  const root = unwrapHtmlElement(html);
  if (!root || root.querySelector('[data-stagecraft-injected="true"]')) return;

  const target =
    root.querySelector('.tab[data-tab="appearance"]')
    ?? root.querySelector('section[data-tab="appearance"]')
    ?? root.querySelector('[data-tab="appearance"]')
    ?? root.querySelector("form");
  if (!target) return;

  const flags = getTokenFlags(app.token ?? app.document ?? app.actor?.prototypeToken);
  const uid = `sc25-${Math.random().toString(36).slice(2, 8)}`;

  const wrap = document.createElement("div");
  wrap.innerHTML = renderTokenConfigMarkup(flags, uid).trim();
  const fieldset = wrap.firstElementChild;
  if (!fieldset) return;

  target.appendChild(fieldset);
  wireInjectedFieldset(fieldset);
}

export function registerTokenConfigHooks() {
  Hooks.on("renderPrototypeTokenConfig", (app, html) => injectIntoTokenSheet(app, html));
  Hooks.on("renderTokenConfig", (app, html) => injectIntoTokenSheet(app, html));
}
