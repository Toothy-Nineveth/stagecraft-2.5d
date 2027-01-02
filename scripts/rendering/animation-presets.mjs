import { MODULE_ID, SETTING_ANIMATION_PRESETS } from "../core/constants.mjs";
import { deepCloneSafe, randomIdSafe } from "../core/foundry-compat.mjs";

const SHORT_PREFIX = "SC25";
const LEGACY_B64_PREFIX = "SC25D:";
const B32_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const B32_LOOKUP = (() => {
  const map = Object.create(null);
  for (let i = 0; i < B32_ALPHABET.length; i++) map[B32_ALPHABET[i]] = i;
  map.O = 0; map.I = 1; map.L = 1;
  return map;
})();

const TRIGGERS = ["idle", "move", "damage", "select", "spawn", "manual"];
const EASINGS = ["linear", "easeInOut", "easeOutBack", "bounce", "stepped"];
const WAVES = ["none", "sine", "cos", "triangle", "decay", "pulse"];
const CHANNEL_KEYS = ["offsetX", "offsetY", "rotation", "scaleX", "scaleY", "alpha", "flash"];

const VALID_TRIGGERS = new Set(TRIGGERS);
const VALID_EASINGS = new Set(EASINGS);
const VALID_WAVES = new Set(WAVES);

const CHANNEL_LIMITS = {
  offsetX:  { minAmp: -120, maxAmp: 120 },
  offsetY:  { minAmp: -120, maxAmp: 120 },
  rotation: { minAmp: -3.14, maxAmp: 3.14 },
  scaleX:   { minAmp: -1.2, maxAmp: 1.2 },
  scaleY:   { minAmp: -1.2, maxAmp: 1.2 },
  alpha:    { minAmp: -0.95, maxAmp: 0.95 },
  flash:    { minAmp: 0, maxAmp: 1.0 }
};

function makeChannel(wave = "none", amp = 0, freq = 1, phase = 0) {
  return { wave, amp, freq, phase };
}

function makeFx({ swayAmp = 0, swaySpeed = 1.0, trailStrength = 0, trailColor = "#111026" } = {}) {
  return { swayAmp, swaySpeed, trailStrength, trailColor };
}

export const DEFAULT_ANIMATION_PRESETS = Object.freeze([
  {
    id: "ghost-float",
    name: "Ethereal Float",
    trigger: "idle",
    durationMs: 2200,
    loop: true,
    easing: "linear",
    fx: makeFx(),
    channels: {
      offsetX: makeChannel("sine", 3, 0.6, 0),
      offsetY: makeChannel("sine", 11, 1, 0),
      rotation: makeChannel("sine", 0.04, 0.6, 0),
      scaleX: makeChannel("none", 0, 1, 0),
      scaleY: makeChannel("none", 0, 1, 0),
      alpha: makeChannel("sine", -0.14, 1, 0),
      flash: makeChannel("none", 0, 1, 0)
    }
  },
  {
    id: "tabletop-hop",
    name: "Springy Piece Hop",
    trigger: "move",
    durationMs: 400,
    loop: false,
    easing: "easeInOut",
    fx: makeFx(),
    channels: {
      offsetX: makeChannel("none", 0, 1, 0),
      offsetY: makeChannel("pulse", 22, 1, 0),
      rotation: makeChannel("sine", 0.09, 1, 0),
      scaleX: makeChannel("pulse", -0.1, 1, 0),
      scaleY: makeChannel("pulse", 0.14, 1, 0),
      alpha: makeChannel("none", 0, 1, 0),
      flash: makeChannel("none", 0, 1, 0)
    }
  },
  {
    id: "card-recoil",
    name: "Cardboard Recoil",
    trigger: "damage",
    durationMs: 500,
    loop: false,
    easing: "linear",
    fx: makeFx(),
    channels: {
      offsetX: makeChannel("decay", 14, 3.4, 0),
      offsetY: makeChannel("pulse", 8, 1, 0),
      rotation: makeChannel("decay", 0.28, 3.2, 0),
      scaleX: makeChannel("pulse", 0.16, 1, 0),
      scaleY: makeChannel("pulse", -0.16, 1, 0),
      alpha: makeChannel("none", 0, 1, 0),
      flash: makeChannel("pulse", 0.9, 1, 0)
    }
  },
  {
    id: "heroic-spin",
    name: "360 Card Spin",
    trigger: "manual",
    durationMs: 650,
    loop: false,
    easing: "easeInOut",
    fx: makeFx(),
    channels: {
      offsetX: makeChannel("none", 0, 1, 0),
      offsetY: makeChannel("pulse", 28, 1, 0),
      rotation: makeChannel("none", 0, 1, 0),
      scaleX: makeChannel("cos", 1.0, 1, 0),
      scaleY: makeChannel("pulse", 0.1, 1, 0),
      alpha: makeChannel("none", 0, 1, 0),
      flash: makeChannel("pulse", 0.3, 1, 0)
    }
  }
]);

function normalizeHex(hex, fallback = "#111026") {
  if (typeof hex !== "string") return fallback;
  const clean = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return `#${clean.toLowerCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toLowerCase();
  }
  return fallback;
}

export function sanitizePreset(raw, fallbackName = "Custom Preset") {
  if (!raw || typeof raw !== "object") return null;
  const cleanId = String(raw.id || `preset-${randomIdSafe(6)}`)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .slice(0, 48) || `preset-${randomIdSafe(6)}`;
  const name = String(raw.name || fallbackName).trim().slice(0, 48) || fallbackName;
  const trigger = VALID_TRIGGERS.has(raw.trigger) ? raw.trigger : "manual";
  const easing = VALID_EASINGS.has(raw.easing) ? raw.easing : "linear";
  const durationMs = Math.min(6500, Math.max(150, Math.round(Number(raw.durationMs) || 1000)));
  const loop = Boolean(raw.loop);

  const channels = {};
  const srcCh = raw.channels && typeof raw.channels === "object" ? raw.channels : {};
  for (const [key, lim] of Object.entries(CHANNEL_LIMITS)) {
    const c = srcCh[key] && typeof srcCh[key] === "object" ? srcCh[key] : {};
    const wave = VALID_WAVES.has(c.wave) ? c.wave : "none";
    const amp = Math.min(lim.maxAmp, Math.max(lim.minAmp, Number(c.amp) || 0));
    const freq = Math.min(6.4, Math.max(0.2, Number(c.freq) || 1));
    const phase = Math.min(1, Math.max(-1, Number(c.phase) || 0));
    channels[key] = { wave, amp, freq, phase };
  }

  const srcFx = raw.fx && typeof raw.fx === "object" ? raw.fx : {};
  const fx = {
    swayAmp: Math.min(28, Math.max(0, Number(srcFx.swayAmp) || 0)),
    swaySpeed: Math.min(4.0, Math.max(0.15, Number(srcFx.swaySpeed) || 1.0)),
    trailStrength: Math.min(1.0, Math.max(0, Number(srcFx.trailStrength) || 0)),
    trailColor: normalizeHex(srcFx.trailColor, "#111026")
  };

  return { id: cleanId, name, trigger, durationMs, loop, easing, fx, channels };
}

export function createBlankPreset(overrides = {}) {
  return sanitizePreset({
    id: `preset-${randomIdSafe(6)}`,
    name: "New Preset",
    trigger: "idle",
    durationMs: 1800,
    loop: true,
    easing: "linear",
    fx: makeFx(),
    channels: {
      offsetY: makeChannel("sine", 8, 1, 0)
    },
    ...overrides
  });
}

function crc8(bytes) {
  let crc = 0x5a;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x80) ? (((crc << 1) ^ 0x07) & 0xff) : ((crc << 1) & 0xff);
    }
  }
  return crc;
}

function bytesToBase32(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32ToBytes(str) {
  const clean = str.toUpperCase().replace(/[^0-9A-Z]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = B32_LOOKUP[clean[i]];
    if (idx === undefined) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function formatGroupedCode(rawChars) {
  const chunks = [];
  for (let i = 0; i < rawChars.length; i += 4) chunks.push(rawChars.slice(i, i + 4));
  return `${SHORT_PREFIX}-${chunks.join("-")}`;
}

// Bit-packs channels, sway/trail FX, and a CRC-8 checksum into a short Crockford Base32 share code.
export function encodePresetShareCode(preset, { includeName = false } = {}) {
  const clean = sanitizePreset(preset);
  if (!clean) throw new Error("Invalid animation preset.");

  const trigIdx = Math.max(0, TRIGGERS.indexOf(clean.trigger));
  const easeIdx = Math.max(0, EASINGS.indexOf(clean.easing));
  const durStep = Math.min(127, Math.max(0, Math.round((clean.durationMs - 150) / 50)));

  let mask = 0;
  const chBytes = [];
  for (let i = 0; i < CHANNEL_KEYS.length; i++) {
    const key = CHANNEL_KEYS[i];
    const ch = clean.channels[key];
    const wIdx = WAVES.indexOf(ch.wave);
    if (wIdx <= 0 || Math.abs(ch.amp) < 1e-4) continue;
    mask |= 1 << i;
    const lim = CHANNEL_LIMITS[key];
    const freqStep = Math.min(31, Math.max(0, Math.round((ch.freq - 0.2) / 0.2)));
    const normAmp = (ch.amp - lim.minAmp) / Math.max(1e-5, lim.maxAmp - lim.minAmp);
    const ampByte = Math.min(255, Math.max(0, Math.round(normAmp * 255)));
    chBytes.push(((wIdx & 0x07) << 5) | (freqStep & 0x1f));
    chBytes.push(ampByte);
  }

  const hasFx = clean.fx.swayAmp > 0.05 || clean.fx.trailStrength > 0.02;
  const fxBytes = [];
  if (hasFx) {
    const swayAmpB = Math.min(255, Math.max(0, Math.round((clean.fx.swayAmp / 28) * 255)));
    const swaySpdB = Math.min(63, Math.max(0, Math.round(((clean.fx.swaySpeed - 0.15) / 3.85) * 63)));
    const trailStrB = Math.min(15, Math.max(0, Math.round(clean.fx.trailStrength * 15)));
    const hex = clean.fx.trailColor.slice(1);
    const r4 = parseInt(hex.slice(0, 2), 16) >>> 4;
    const g4 = parseInt(hex.slice(2, 4), 16) >>> 4;
    const b4 = parseInt(hex.slice(4, 6), 16) >>> 4;
    fxBytes.push(
      swayAmpB,
      ((swaySpdB & 0x3f) << 2) | ((trailStrB >>> 2) & 0x03),
      ((trailStrB & 0x03) << 6) | ((r4 & 0x0f) << 2) | ((g4 >>> 2) & 0x03),
      ((g4 & 0x03) << 6) | ((b4 & 0x0f) << 2)
    );
  }

  const version = hasFx ? 2 : 1;
  const body = new Uint8Array(3 + chBytes.length + fxBytes.length);
  body[0] = (version << 6) | ((trigIdx & 0x07) << 3) | (easeIdx & 0x07);
  body[1] = ((clean.loop ? 1 : 0) << 7) | (durStep & 0x7f);
  body[2] = mask & 0x7f;
  for (let i = 0; i < chBytes.length; i++) body[3 + i] = chBytes[i];
  for (let i = 0; i < fxBytes.length; i++) body[3 + chBytes.length + i] = fxBytes[i];

  const full = new Uint8Array(body.length + 1);
  full.set(body, 0);
  full[body.length] = crc8(body);

  const grouped = formatGroupedCode(bytesToBase32(full));
  if (includeName && clean.name) {
    const slug = clean.name.replace(/[^a-zA-Z0-9 _-]/g, "").trim().replace(/\s+/g, "_").slice(0, 24);
    if (slug) return `${grouped}:${slug}`;
  }
  return grouped;
}

function decodeShortCodeToken(token) {
  const parts = token.trim().split(":");
  const codePart = parts[0].trim().toUpperCase();
  const labelSlug = parts[1]?.trim().replace(/_/g, " ") || "";

  if (!codePart.startsWith(`${SHORT_PREFIX}-`)) return null;
  const payloadStr = codePart.slice(SHORT_PREFIX.length + 1);
  const bytes = base32ToBytes(payloadStr);
  if (!bytes || bytes.length < 4) return { error: "Code is too short or contains invalid characters." };

  const body = bytes.subarray(0, bytes.length - 1);
  const expectedCrc = bytes[bytes.length - 1];
  if (crc8(body) !== expectedCrc) return { error: "Code checksum mismatch — check for typos." };

  const version = (body[0] >>> 6) & 0x03;
  if (version !== 1 && version !== 2) return { error: "Unsupported preset code version." };

  const trigIdx = (body[0] >>> 3) & 0x07;
  const easeIdx = body[0] & 0x07;
  const loop = Boolean((body[1] >>> 7) & 0x01);
  const durStep = body[1] & 0x7f;
  const mask = body[2] & 0x7f;

  const channels = {};
  let cursor = 3;
  for (let i = 0; i < CHANNEL_KEYS.length; i++) {
    const key = CHANNEL_KEYS[i];
    if (!(mask & (1 << i))) {
      channels[key] = makeChannel("none", 0, 1, 0);
      continue;
    }
    if (cursor + 1 >= body.length) return { error: "Truncated preset code." };
    const b0 = body[cursor++];
    const b1 = body[cursor++];
    const wIdx = (b0 >>> 5) & 0x07;
    const freqStep = b0 & 0x1f;
    const lim = CHANNEL_LIMITS[key];
    const amp = Number((lim.minAmp + (b1 / 255) * (lim.maxAmp - lim.minAmp)).toFixed(3));
    const freq = Number((0.2 + freqStep * 0.2).toFixed(2));
    channels[key] = makeChannel(WAVES[wIdx] || "none", amp, freq, 0);
  }

  let fx = makeFx();
  if (version === 2 && cursor + 3 < body.length) {
    const f0 = body[cursor++];
    const f1 = body[cursor++];
    const f2 = body[cursor++];
    const f3 = body[cursor++];
    const swayAmp = Number(((f0 / 255) * 28).toFixed(2));
    const swaySpeed = Number((0.15 + ((f1 >>> 2) & 0x3f) / 63 * 3.85).toFixed(2));
    const trailNib = ((f1 & 0x03) << 2) | ((f2 >>> 6) & 0x03);
    const trailStrength = Number((trailNib / 15).toFixed(2));
    const r4 = (f2 >>> 2) & 0x0f;
    const g4 = ((f2 & 0x03) << 2) | ((f3 >>> 6) & 0x03);
    const b4 = (f3 >>> 2) & 0x0f;
    const toHex2 = (nib) => ((nib << 4) | nib).toString(16).padStart(2, "0");
    fx = { swayAmp, swaySpeed, trailStrength, trailColor: `#${toHex2(r4)}${toHex2(g4)}${toHex2(b4)}` };
  }

  const tag = payloadStr.replace(/[^0-9A-Z]/g, "").slice(0, 6).toLowerCase();
  const preset = sanitizePreset({
    id: `code-${tag}`,
    name: labelSlug || `Preset ${tag.toUpperCase()}`,
    trigger: TRIGGERS[trigIdx] || "manual",
    easing: EASINGS[easeIdx] || "linear",
    durationMs: 150 + durStep * 50,
    loop,
    fx,
    channels
  });
  return { preset };
}

function decodeBase64Utf8(b64) {
  if (typeof Buffer !== "undefined") return Buffer.from(b64, "base64").toString("utf8");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// Accepts single or multi-line SC25-XXXX codes (e.g. a Patreon batch of 5 codes) as well as JSON presets.
export function decodePresetInstallCode(input) {
  if (typeof input !== "string") return { ok: false, error: "Code must be a string." };
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, error: "Paste one or more SC25 codes or a JSON preset." };

  const codeMatches = trimmed.match(/SC25-[0-9A-Za-z-]+(?::[A-Za-z0-9_-]+)?/gi);
  if (codeMatches?.length) {
    const presets = [];
    for (const token of codeMatches) {
      const res = decodeShortCodeToken(token);
      if (res?.error) return { ok: false, error: `${token}: ${res.error}` };
      if (res?.preset) presets.push(res.preset);
    }
    return presets.length ? { ok: true, presets } : { ok: false, error: "No valid SC25 codes found." };
  }

  try {
    let payloadStr = trimmed;
    if (trimmed.startsWith(LEGACY_B64_PREFIX)) {
      payloadStr = decodeBase64Utf8(trimmed.slice(LEGACY_B64_PREFIX.length).trim());
    } else {
      const firstBrace = trimmed.indexOf("{");
      const lastBrace = trimmed.lastIndexOf("}");
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        payloadStr = trimmed.slice(firstBrace, lastBrace + 1);
      }
    }
    const parsed = JSON.parse(payloadStr);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const presets = items.map((item) => sanitizePreset(item)).filter(Boolean);
    if (!presets.length) return { ok: false, error: "No valid preset fields found." };
    return { ok: true, presets };
  } catch (err) {
    return { ok: false, error: `Invalid preset code: ${err?.message ?? "parse error"}` };
  }
}

const RANDOM_ADJECTIVES = ["Phantom", "Velvet", "Gilded", "Astral", "Cinder", "Paper", "Crisp", "Clockwork", "Drifting", "Bouncy", "Breezy", "Snappy"];
const RANDOM_NOUNS = ["Drift", "Hop", "Recoil", "Spin", "Pulse", "Flutter", "Stride", "Shimmer", "Pop", "Bounce", "Twirl", "Bob"];

export function generateRandomPresets(count = 5) {
  const n = Math.min(20, Math.max(1, Math.round(Number(count) || 5)));
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const rand = (min, max, step = 0.05) => {
    const raw = min + Math.random() * (max - min);
    return Number((Math.round(raw / step) * step).toFixed(3));
  };

  const archetypes = [
    () => ({
      trigger: "idle",
      loop: true,
      durationMs: Math.round(rand(1600, 3200, 100)),
      easing: "linear",
      fx: makeFx(),
      channels: {
        offsetX: makeChannel("sine", rand(2, 8, 0.5), rand(0.4, 1.2, 0.2), 0),
        offsetY: makeChannel("sine", rand(6, 18, 1), rand(0.6, 1.4, 0.2), 0),
        rotation: makeChannel("sine", rand(0.02, 0.08, 0.01), rand(0.4, 1.0, 0.2), 0)
      }
    }),
    () => ({
      trigger: "move",
      loop: false,
      durationMs: Math.round(rand(300, 650, 50)),
      easing: pick(["easeInOut", "bounce", "easeOutBack"]),
      fx: makeFx(),
      channels: {
        offsetY: makeChannel("pulse", rand(14, 34, 2), 1, 0),
        rotation: makeChannel("sine", rand(0.06, 0.18, 0.02), 1, 0),
        scaleY: makeChannel("pulse", rand(0.08, 0.22, 0.02), 1, 0)
      }
    }),
    () => ({
      trigger: "damage",
      loop: false,
      durationMs: Math.round(rand(350, 700, 50)),
      easing: "linear",
      fx: makeFx(),
      channels: {
        offsetX: makeChannel("decay", rand(10, 26, 2), rand(2.4, 4.4, 0.2), 0),
        rotation: makeChannel("decay", rand(0.18, 0.4, 0.02), rand(2.4, 4.0, 0.2), 0),
        flash: makeChannel("pulse", rand(0.55, 0.95, 0.05), 1, 0)
      }
    }),
    () => ({
      trigger: "select",
      loop: false,
      durationMs: Math.round(rand(250, 550, 50)),
      easing: pick(["easeOutBack", "bounce"]),
      fx: makeFx(),
      channels: {
        offsetY: makeChannel("pulse", rand(8, 22, 2), 1, 0),
        scaleX: makeChannel("pulse", rand(-0.14, 0.18, 0.02), 1, 0),
        scaleY: makeChannel("pulse", rand(0.08, 0.24, 0.02), 1, 0)
      }
    }),
    () => ({
      trigger: "manual",
      loop: false,
      durationMs: Math.round(rand(500, 950, 50)),
      easing: pick(["easeInOut", "easeOutBack"]),
      fx: makeFx(),
      channels: {
        offsetY: makeChannel("pulse", rand(18, 38, 2), 1, 0),
        scaleX: makeChannel("cos", 1.0, 1, 0),
        flash: makeChannel("pulse", rand(0.2, 0.5, 0.05), 1, 0)
      }
    })
  ];

  const usedNames = new Set();
  const out = [];
  for (let i = 0; i < n; i++) {
    let name = `${pick(RANDOM_ADJECTIVES)} ${pick(RANDOM_NOUNS)}`;
    while (usedNames.has(name)) name = `${pick(RANDOM_ADJECTIVES)} ${pick(RANDOM_NOUNS)}`;
    usedNames.add(name);
    const base = archetypes[i % archetypes.length]();
    const preset = sanitizePreset({
      id: `gen-${randomIdSafe(6)}`,
      name,
      ...base
    });
    out.push({
      preset,
      code: encodePresetShareCode(preset, { includeName: true })
    });
  }
  return out;
}

function applyEasing(t, easing) {
  const x = Math.min(1, Math.max(0, t));
  switch (easing) {
    case "easeInOut":
      return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
    case "easeOutBack": {
      const c1 = 1.70158;
      const c3 = c1 + 1;
      return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
    }
    case "bounce": {
      const n1 = 7.5625, d1 = 2.75;
      let u = x;
      if (u < 1 / d1) return n1 * u * u;
      if (u < 2 / d1) return n1 * (u -= 1.5 / d1) * u + 0.75;
      if (u < 2.5 / d1) return n1 * (u -= 2.25 / d1) * u + 0.9375;
      return n1 * (u -= 2.625 / d1) * u + 0.984375;
    }
    case "stepped":
      return Math.floor(x * 8) / 8;
    default:
      return x;
  }
}

function sampleWave(channel, tNorm, rawProgress) {
  if (!channel || channel.wave === "none" || !channel.amp) return 0;
  const f = Math.max(0.1, Number(channel.freq) || 1);
  const p = Number(channel.phase) || 0;
  const angle = (tNorm * f + p) * Math.PI * 2;
  switch (channel.wave) {
    case "sine":
      return Math.sin(angle) * channel.amp;
    case "cos":
      return Math.cos(angle) * channel.amp;
    case "triangle": {
      const cyc = ((tNorm * f + p) % 1 + 1) % 1;
      return (1 - 4 * Math.abs(cyc - 0.5)) * channel.amp;
    }
    case "decay": {
      const env = Math.exp(-3.5 * Math.max(0, rawProgress));
      return Math.sin(angle) * env * channel.amp;
    }
    case "pulse": {
      const cyc = ((tNorm * f + p) % 1 + 1) % 1;
      return Math.sin(cyc * Math.PI) * channel.amp;
    }
    default:
      return 0;
  }
}

export function evaluateAnimationPreset(preset, elapsedSec) {
  const zero = {
    offsetX: 0,
    offsetY: 0,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    alphaMul: 1,
    flash: 0,
    swayAmp: 0,
    swaySpeed: 1,
    trailStrength: 0,
    trailColor: "#111026",
    finished: true
  };
  if (!preset?.channels) return zero;

  const durSec = Math.max(0.12, (Number(preset.durationMs) || 1000) / 1000);
  const rawProgress = preset.loop ? ((elapsedSec / durSec) % 1 + 1) % 1 : Math.min(1, Math.max(0, elapsedSec / durSec));
  const finished = !preset.loop && elapsedSec >= durSec;
  if (finished) return zero;

  const eased = applyEasing(rawProgress, preset.easing);
  const ch = preset.channels;
  const fx = preset.fx ?? {};

  const sxDelta = sampleWave(ch.scaleX, eased, rawProgress);
  const syDelta = sampleWave(ch.scaleY, eased, rawProgress);
  const scaleX = ch.scaleX?.wave === "cos" && Math.abs(ch.scaleX.amp) >= 0.95
    ? (Math.abs(sxDelta) < 0.04 ? (sxDelta < 0 ? -0.04 : 0.04) : sxDelta)
    : Math.max(0.1, 1 + sxDelta);

  return {
    offsetX: sampleWave(ch.offsetX, eased, rawProgress),
    offsetY: sampleWave(ch.offsetY, eased, rawProgress),
    rotation: sampleWave(ch.rotation, eased, rawProgress),
    scaleX,
    scaleY: Math.max(0.1, 1 + syDelta),
    alphaMul: Math.min(1, Math.max(0.05, 1 + sampleWave(ch.alpha, eased, rawProgress))),
    flash: Math.min(1, Math.max(0, sampleWave(ch.flash, eased, rawProgress))),
    swayAmp: Number(fx.swayAmp) || 0,
    swaySpeed: Number(fx.swaySpeed) || 1.0,
    trailStrength: Number(fx.trailStrength) || 0,
    trailColor: fx.trailColor || "#111026",
    finished: false
  };
}

const _runtimePresets = new Map();
let _storeHydrated = false;

function hydrateStore() {
  _runtimePresets.clear();
  let saved = null;
  try {
    if (globalThis.game?.settings?.get) {
      saved = globalThis.game.settings.get(MODULE_ID, SETTING_ANIMATION_PRESETS);
    }
  } catch {
  }
  const source = Array.isArray(saved) && saved.length > 0 ? saved : DEFAULT_ANIMATION_PRESETS;
  for (const item of source) {
    const clean = sanitizePreset(item);
    if (clean) _runtimePresets.set(clean.id, clean);
  }
  _storeHydrated = true;
}

export function refreshAnimationPresetCache() {
  hydrateStore();
}

export function getAnimationPresets() {
  if (!_storeHydrated) hydrateStore();
  return [..._runtimePresets.values()].map((p) => deepCloneSafe(p));
}

export function getAnimationPresetById(id) {
  if (!id) return null;
  if (!_storeHydrated) hydrateStore();
  return _runtimePresets.get(id) ?? null;
}

export async function saveAnimationPresets(list) {
  const cleaned = [];
  const seen = new Set();
  for (const item of list ?? []) {
    const p = sanitizePreset(item);
    if (p && !seen.has(p.id)) {
      seen.add(p.id);
      cleaned.push(p);
    }
  }
  _runtimePresets.clear();
  for (const p of cleaned) _runtimePresets.set(p.id, p);
  _storeHydrated = true;

  if (globalThis.game?.settings?.set && globalThis.game?.user?.isGM) {
    await globalThis.game.settings.set(MODULE_ID, SETTING_ANIMATION_PRESETS, cleaned);
  }
  return cleaned.map((p) => deepCloneSafe(p));
}

export async function upsertAnimationPresets(incoming) {
  const existing = getAnimationPresets();
  const byId = new Map(existing.map((p) => [p.id, p]));
  const added = [];
  for (const raw of Array.isArray(incoming) ? incoming : [incoming]) {
    const clean = sanitizePreset(raw);
    if (!clean) continue;
    byId.set(clean.id, clean);
    added.push(clean);
  }
  await saveAnimationPresets([...byId.values()]);
  return added;
}

export async function installPresetFromCode(codeStr) {
  const parsed = decodePresetInstallCode(codeStr);
  if (!parsed.ok) return parsed;
  const installed = await upsertAnimationPresets(parsed.presets);
  return { ok: true, presets: installed };
}
