import { getTokenFlags } from "../core/scene-data.mjs";
import { getTokenMesh, isTokenProne, loadTextureSafe } from "../core/foundry-compat.mjs";
import { computeDepthEffects, computeDirectionalShadow } from "../math/plane-solver.mjs";
import { evaluateAnimationPreset, getAnimationPresetById } from "./animation-presets.mjs";
import {
  createPaperCutoutFilter,
  createReflectionFilter,
  createShadowSilhouetteFilter,
  hexToRgbArray,
  reflectionTypeToMode,
  rgbArrayToInt
} from "./shaders.mjs";

const MESH_SEGMENTS = 5;
const MAX_TRAIL_SLOTS = 10;

export class CutoutActor {
  constructor(token, stageRenderer) {
    this.token = token;
    this.stage = stageRenderer;
    this.destroyed = false;

    this.standeeContainer = new PIXI.Container();
    this.standeeContainer.sortableChildren = false;
    this.standeeContainer.eventMode = "none";
    this.standeeContainer.visible = false;

    this.shadowContainer = new PIXI.Container();
    this.shadowContainer.eventMode = "none";
    this.shadowContainer.visible = false;

    this.selectionRingGfx = new PIXI.Graphics();
    this.selectionRingGfx.visible = false;
    this.shadowContainer.addChild(this.selectionRingGfx);

    this.reflectionContainer = new PIXI.Container();
    this.reflectionContainer.eventMode = "none";
    this.reflectionContainer.visible = false;

    this.trailLayer = new PIXI.Container();
    this.trailLayer.eventMode = "none";
    this.trailLayer.visible = false;
    this.standeeContainer.addChild(this.trailLayer);

    this.elevationPlumbGfx = new PIXI.Graphics();
    this.elevationPlumbGfx.visible = false;
    this.standeeContainer.addChild(this.elevationPlumbGfx);

    this.sprite = new PIXI.Sprite(PIXI.Texture.EMPTY);
    this.sprite.anchor.set(0.5, 0.96);
    this.sprite.visible = false;
    this.standeeContainer.addChild(this.sprite);

    this.proneMesh = null;
    this.shadowMesh = null;
    this.shadowSilhouetteFilter = null;
    this.shadowBlurFilter = null;
    this._shadowBlurAttached = false;

    this.reflectionSprite = null;
    this.reflectionFilter = null;
    this.reflectionBlurFilter = null;
    this._reflBlurAttached = false;

    this.cutoutFilter = null;
    this._cutoutFilterFailed = false;
    this.dofBlurFilter = null;
    this._filterMask = 0;

    this._cachedFlags = getTokenFlags(token);
    const flags = this._cachedFlags;
    this.frontSrc = "";
    this.backSrc = "";
    const existingTex = !flags.standeeImage ? getTokenMesh(token)?.texture : null;
    this.frontTexture = (existingTex && existingTex !== PIXI.Texture.EMPTY && existingTex.width > 1)
      ? existingTex
      : PIXI.Texture.EMPTY;
    this.backTexture = null;

    this.facingLeft = flags.defaultFacing === "left";
    this.targetFacingLeft = this.facingLeft;
    this.showingBack = false;
    this.targetShowingBack = false;

    this.flipProgress = 1.0;
    this.flipSwapped = true;

    this.proneProgress = isTokenProne(token, flags) ? 1.0 : 0.0;
    this.proneDirection = 1;

    this.wobbleAngle = 0;
    this.wobbleVelocity = 0;
    this.wobbleSquash = 0;
    this.hitFlash = 0;

    this._lastX = token.x;
    this._lastY = token.y;
    this._lastV = null;
    this.hopPhase = 0;
    this.hopActive = false;
    this.hopDecay = 0;

    const initiallyHidden = Boolean(token.document?.hidden);
    this.fadeAlpha = flags.fadeAnimation === "none" ? (initiallyHidden ? 0.35 : 1.0) : 0.0;
    this.targetFadeAlpha = this._computeDesiredAlpha(token);

    this.currentAmbient = [1.0, 1.0, 1.0];
    this._targetAmbient = [1.0, 1.0, 1.0];
    this._ambientLastSampleTime = -10;
    this._ambientLastX = -9999;
    this._ambientLastY = -9999;

    this.lastPlaneId = null;
    this._origHitArea = token.hitArea;
    this._floatSeed = Math.random() * Math.PI * 2;
    this._meshSuppressed = false;
    this._borderHidden = false;
    this._lastRingSig = "";
    this._lastPlumbSig = "";
    this._activeOneShot = null;
    this._trailSlots = [];
    this._trailSpawnCd = 0;
    this._trailIdlePhase = Math.random() * Math.PI * 2;

    if (this.frontTexture !== PIXI.Texture.EMPTY) this._syncActiveTexture();
    this._textureReady = this.refreshTextures();
  }

  invalidateFlags() {
    this._cachedFlags = null;
  }

  _getFlags() {
    if (!this._cachedFlags) this._cachedFlags = getTokenFlags(this.token);
    return this._cachedFlags;
  }

  _ensureProneMesh() {
    if (this.proneMesh) return this.proneMesh;
    this.proneMesh = new PIXI.SimplePlane(this._getActiveTexture() || PIXI.Texture.EMPTY, MESH_SEGMENTS, MESH_SEGMENTS);
    this.proneMesh.visible = false;
    this.proneMesh.filters = this.sprite.filters;
    this.standeeContainer.addChild(this.proneMesh);
    return this.proneMesh;
  }

  _ensureShadowMesh() {
    if (this.shadowMesh) return this.shadowMesh;
    this.shadowMesh = new PIXI.SimplePlane(this._getActiveTexture() || PIXI.Texture.EMPTY, 3, 3);
    this.shadowSilhouetteFilter = createShadowSilhouetteFilter();
    this.shadowBlurFilter = new PIXI.BlurFilter(2.5, 2);
    this.shadowMesh.filters = this.shadowSilhouetteFilter ? [this.shadowSilhouetteFilter] : null;
    this._shadowBlurAttached = false;
    this.shadowContainer.addChildAt(this.shadowMesh, 0);
    return this.shadowMesh;
  }

  _ensureReflectionSprite() {
    if (this.reflectionSprite) return this.reflectionSprite;
    this.reflectionSprite = new PIXI.Sprite(this._getActiveTexture() || PIXI.Texture.EMPTY);
    this.reflectionSprite.anchor.set(0.5, 0.96);
    this.reflectionFilter = createReflectionFilter();
    this.reflectionBlurFilter = new PIXI.BlurFilter(1.2, 2);
    this.reflectionSprite.filters = this.reflectionFilter ? [this.reflectionFilter] : null;
    this._reflBlurAttached = false;
    this.reflectionContainer.addChild(this.reflectionSprite);
    return this.reflectionSprite;
  }

  _syncCutoutFilterAttachments(needCutout, needBlur) {
    if (needCutout && !this.cutoutFilter && !this._cutoutFilterFailed) {
      this.cutoutFilter = createPaperCutoutFilter();
      if (!this.cutoutFilter) this._cutoutFilterFailed = true;
    }
    const useCutout = Boolean(needCutout && this.cutoutFilter);
    const nextMask = (useCutout ? 1 : 0) | (needBlur ? 2 : 0);
    if (nextMask === this._filterMask) return;
    this._filterMask = nextMask;

    if (needBlur && !this.dofBlurFilter) this.dofBlurFilter = new PIXI.BlurFilter(0, 2);

    const list = [];
    if (useCutout) list.push(this.cutoutFilter);
    if (needBlur && this.dofBlurFilter) list.push(this.dofBlurFilter);
    const assigned = list.length > 0 ? list : null;

    this.sprite.filters = assigned;
    if (this.proneMesh) this.proneMesh.filters = assigned;
  }

  _computeDesiredAlpha(token) {
    const doc = token?.document;
    if (!doc) return 1.0;
    if (doc.hidden) return globalThis.game?.user?.isGM ? 0.42 : 0.0;
    return Number(doc.alpha ?? 1.0);
  }

  _getActiveTexture() {
    return (this.showingBack && this.backTexture) ? this.backTexture : this.frontTexture;
  }

  async refreshTextures() {
    if (this.destroyed) return;
    this.invalidateFlags();
    const flags = this._getFlags();
    const desiredFront = flags.standeeImage?.trim() || this.token.document?.texture?.src || "";
    const desiredBack = flags.backImage?.trim() || "";

    if (desiredFront && desiredFront !== this.frontSrc) {
      this.frontSrc = desiredFront;
      const tex = await loadTextureSafe(desiredFront);
      if (this.destroyed) return;
      if (tex && tex !== PIXI.Texture.EMPTY) {
        this.frontTexture = tex;
      } else {
        const fallbackTex = getTokenMesh(this.token)?.texture;
        if (fallbackTex && fallbackTex !== PIXI.Texture.EMPTY) this.frontTexture = fallbackTex;
      }
    }

    if (desiredBack !== this.backSrc) {
      this.backSrc = desiredBack;
      if (desiredBack) {
        const tex = await loadTextureSafe(desiredBack);
        if (this.destroyed) return;
        this.backTexture = tex || null;
      } else {
        this.backTexture = null;
      }
    }

    this._syncActiveTexture();
  }

  _syncActiveTexture() {
    if (this.destroyed || !globalThis.PIXI) return;
    const tex = this._getActiveTexture();
    if (!tex || tex === PIXI.Texture.EMPTY) return;
    if (this.sprite.texture !== tex) this.sprite.texture = tex;
    if (this.proneMesh && this.proneMesh.texture !== tex) this.proneMesh.texture = tex;
    if (this.shadowMesh && this.shadowMesh.texture !== tex) this.shadowMesh.texture = tex;
    if (this.reflectionSprite && this.reflectionSprite.texture !== tex) this.reflectionSprite.texture = tex;
  }

  triggerCardFlip(newFacingLeft, newShowingBack = this.targetShowingBack) {
    this.targetFacingLeft = newFacingLeft;
    this.targetShowingBack = newShowingBack;

    if (this.stage.config?.cutoutDefaults?.cardFlipEnabled === false) {
      this.facingLeft = newFacingLeft;
      this.showingBack = newShowingBack;
      this.flipProgress = 1.0;
      this.flipSwapped = true;
      this._syncActiveTexture();
      return;
    }

    if (this.facingLeft !== newFacingLeft || this.showingBack !== newShowingBack) {
      this.flipProgress = 0.0;
      this.flipSwapped = false;
    }
  }

  triggerWobble({ strength = 0.28, flash = 0, squash = 0.14 } = {}) {
    const dir = Math.random() < 0.5 ? -1 : 1;
    this.wobbleVelocity += dir * strength * 16.0;
    this.wobbleSquash = Math.max(this.wobbleSquash, squash);
    if (flash > 0) this.hitFlash = Math.min(1.0, Math.max(this.hitFlash, flash));
  }

  triggerFade(targetAlpha = 1.0) {
    this.targetFadeAlpha = Math.max(0, Math.min(1, targetAlpha));
  }

  playAnimationPreset(presetOrId) {
    const preset = typeof presetOrId === "string" ? getAnimationPresetById(presetOrId) : presetOrId;
    if (!preset) return false;
    const maxSec = preset.loop
      ? Math.max(3.2, ((Number(preset.durationMs) || 1200) / 1000) * 2)
      : Infinity;
    this._activeOneShot = { preset, elapsedSec: 0, maxSec };
    return true;
  }

  notifyMovement(dx, dy, dv = 0) {
    if (Math.abs(dx) > 4) {
      const wantsLeft = dx < 0;
      if (wantsLeft !== this.targetFacingLeft) this.triggerCardFlip(wantsLeft, this.targetShowingBack);
      this.proneDirection = dx >= 0 ? 1 : -1;
    }

    if (this.backTexture && Math.abs(dv) > 0.012) {
      const walkingAway = dv < 0;
      if (walkingAway !== this.targetShowingBack) this.triggerCardFlip(this.targetFacingLeft, walkingAway);
    }

    if (Math.hypot(dx, dy) > 6) {
      const flags = this._getFlags();
      if (flags.movePreset) this.playAnimationPreset(flags.movePreset);
      if (this.stage.config?.cutoutDefaults?.hopOnMoveEnabled !== false) {
        this.hopActive = true;
        this.hopDecay = 0.35;
      }
    }
  }

  suppressNativeMesh(suppress = true) {
    const mesh = getTokenMesh(this.token);
    if (mesh) {
      if (suppress) {
        if (mesh.renderable !== false) mesh.renderable = false;
        this._meshSuppressed = true;
      } else if (this._meshSuppressed) {
        mesh.renderable = true;
        this._meshSuppressed = false;
        if (this._origHitArea && this.token && !this.token.destroyed) {
          this.token.hitArea = this._origHitArea;
        }
      }
    }

    const border = this.token?.border;
    if (border) {
      if (suppress) {
        if (border.alpha !== 0) border.alpha = 0;
        this._borderHidden = true;
      } else if (this._borderHidden) {
        border.alpha = 1;
        this._borderHidden = false;
      }
    }
  }

  update(dtSec, timeSec, sceneConfig, planeResult) {
    if (this.destroyed || !this.token || this.token.destroyed) return;

    const flags = this._getFlags();
    if ((!this.sprite.texture || this.sprite.texture === PIXI.Texture.EMPTY) && !flags.standeeImage) {
      const liveTex = getTokenMesh(this.token)?.texture;
      if (liveTex && liveTex !== PIXI.Texture.EMPTY && liveTex.width > 1) {
        this.frontTexture = liveTex;
        this._syncActiveTexture();
      }
    }

    const tex = this.sprite.texture;
    if (!this.token.visible || !tex || tex === PIXI.Texture.EMPTY || !planeResult) {
      this.suppressNativeMesh(false);
      this.standeeContainer.visible = false;
      this.shadowContainer.visible = false;
      this.reflectionContainer.visible = false;
      if (this._trailSlots.length) {
        for (const s of this._trailSlots) s.sprite.visible = false;
        this.trailLayer.visible = false;
      }
      return;
    }

    const defaults = sceneConfig.cutoutDefaults;

    this.suppressNativeMesh(true);
    this.standeeContainer.visible = true;
    this.lastPlaneId = planeResult.planeId;

    const groundX = this.token.x + (this.token.w || 100) * 0.5;
    const groundY = this.token.y + (this.token.h || 100) * 0.5;

    const dx = this.token.x - this._lastX;
    const dy = this.token.y - this._lastY;
    const frameDist = Math.hypot(dx, dy);
    const dv = this._lastV !== null ? (planeResult.v - this._lastV) : 0;

    if (frameDist > 0.75) {
      if (Math.abs(dx) > 1.5) {
        const wantsLeft = dx < 0;
        if (wantsLeft !== this.targetFacingLeft) this.triggerCardFlip(wantsLeft, this.targetShowingBack);
        this.proneDirection = dx >= 0 ? 1 : -1;
      }
      if (this.backTexture && Math.abs(dv) > 0.0025) {
        const walkingAway = dv < 0;
        if (walkingAway !== this.targetShowingBack) this.triggerCardFlip(this.targetFacingLeft, walkingAway);
      }
      if (defaults?.hopOnMoveEnabled !== false) {
        const stride = Math.max(24, (canvas?.grid?.size || 100) * 0.65 * Math.max(0.35, planeResult.scale));
        this.hopPhase += frameDist / stride;
        this.hopActive = true;
        this.hopDecay = 0.22;
      }
    } else if (this.hopDecay > 0) {
      this.hopDecay = Math.max(0, this.hopDecay - dtSec);
      const frac = this.hopPhase % 1;
      if (frac > 0.02 && frac < 0.98) this.hopPhase += dtSec * 4.5;
      if (this.hopDecay <= 0) {
        this.hopActive = false;
        this.hopPhase = 0;
      }
    }

    this._lastX = this.token.x;
    this._lastY = this.token.y;
    this._lastV = planeResult.v;

    let flipScaleX = 1.0;
    if (this.flipProgress < 1.0) {
      const durSec = Math.max(0.08, (Number(defaults?.cardFlipDurationMs) || 260) / 1000);
      this.flipProgress = Math.min(1.0, this.flipProgress + dtSec / durSec);
      if (this.flipProgress >= 0.5 && !this.flipSwapped) {
        this.facingLeft = this.targetFacingLeft;
        this.showingBack = this.targetShowingBack;
        this.flipSwapped = true;
        this._syncActiveTexture();
      }
      if (this.flipProgress < 0.5) {
        flipScaleX = Math.max(0.03, Math.cos(this.flipProgress * Math.PI));
      } else {
        const t = (this.flipProgress - 0.5) * 2;
        flipScaleX = Math.sin(t * Math.PI * 0.5) * (1 + 0.08 * Math.sin(t * Math.PI));
      }
    }

    const mirrorSign = (this.facingLeft !== (flags.defaultFacing === "left")) ? -1 : 1;

    if (this.wobbleAngle !== 0 || this.wobbleVelocity !== 0) {
      const accel = -190.0 * this.wobbleAngle - 9.5 * this.wobbleVelocity;
      this.wobbleVelocity += accel * dtSec;
      this.wobbleAngle += this.wobbleVelocity * dtSec;
      if (Math.abs(this.wobbleAngle) < 0.0005 && Math.abs(this.wobbleVelocity) < 0.005) {
        this.wobbleAngle = 0;
        this.wobbleVelocity = 0;
      }
    }
    if (this.wobbleSquash > 0) this.wobbleSquash = Math.max(0, this.wobbleSquash - dtSec * 1.4);
    if (this.hitFlash > 0) this.hitFlash = Math.max(0, this.hitFlash - dtSec * 3.8);

    const proneTarget = isTokenProne(this.token, flags) ? 1.0 : 0.0;
    if (Math.abs(this.proneProgress - proneTarget) > 0.001) {
      const rate = dtSec * 3.8;
      this.proneProgress = proneTarget > this.proneProgress
        ? Math.min(1.0, this.proneProgress + rate)
        : Math.max(0.0, this.proneProgress - rate);
    }

    this.targetFadeAlpha = this._computeDesiredAlpha(this.token);
    if (flags.fadeAnimation === "none") {
      this.fadeAlpha = this.targetFadeAlpha;
    } else if (Math.abs(this.fadeAlpha - this.targetFadeAlpha) > 0.001) {
      const step = dtSec / Math.max(0.08, (Number(defaults?.fadeDurationMs) || 420) / 1000);
      this.fadeAlpha = this.fadeAlpha < this.targetFadeAlpha
        ? Math.min(this.targetFadeAlpha, this.fadeAlpha + step)
        : Math.max(this.targetFadeAlpha, this.fadeAlpha - step);
    }

    const texW = Math.max(1, tex?.orig?.width || tex?.width || 128);
    const texH = Math.max(1, tex?.orig?.height || tex?.height || 128);
    const gridSize = canvas?.grid?.size || 100;
    const sizeFactor = Math.max(Number(this.token.document?.width) || 1, Number(this.token.document?.height) || 1);
    const scale = planeResult.scale;
    const displayH = gridSize * 1.55 * sizeFactor * (Number(flags.scaleMultiplier) || 1.0) * scale;
    const displayW = displayH * (texW / texH);
    const scaleY = displayH / texH;
    const scaleX = displayW / texW;

    let hopY = 0, hopTilt = 0;
    if (this.hopActive) {
      hopY = Math.sin((this.hopPhase % 1) * Math.PI) * (Number(defaults?.hopHeight) || 16) * scale;
      hopTilt = Math.cos(this.hopPhase * Math.PI) * 0.065;
    }

    let floatY = 0;
    if (flags.floatEnabled && this.proneProgress < 0.5) {
      const amp = (Number(flags.floatAmplitude) || 10) * scale;
      const spd = Number(flags.floatSpeed) || 1.4;
      floatY = (0.5 + 0.5 * Math.sin(timeSec * spd * Math.PI * 2 + this._floatSeed)) * amp;
    }

    let presetOffX = 0, presetOffY = 0, presetRot = 0, presetSX = 1, presetSY = 1, presetAlpha = 1, presetFlash = 0;
    let presetSwayAmp = 0, presetSwaySpeed = 1, presetTrailStrength = 0, presetTrailColor = "#111026";
    if (flags.idlePreset && this.proneProgress < 0.5) {
      const idleDef = getAnimationPresetById(flags.idlePreset);
      if (idleDef) {
        const p = evaluateAnimationPreset(idleDef, timeSec + this._floatSeed);
        if (!p.finished) {
          presetOffX += p.offsetX * scale;
          presetOffY += p.offsetY * scale;
          presetRot += p.rotation;
          presetSX *= p.scaleX;
          presetSY *= p.scaleY;
          presetAlpha *= p.alphaMul;
          presetFlash = Math.max(presetFlash, p.flash);
          if (p.swayAmp > presetSwayAmp) {
            presetSwayAmp = p.swayAmp;
            presetSwaySpeed = p.swaySpeed;
          }
          if (p.trailStrength > presetTrailStrength) {
            presetTrailStrength = p.trailStrength;
            presetTrailColor = p.trailColor;
          }
        }
      }
    }
    if (this._activeOneShot) {
      this._activeOneShot.elapsedSec += dtSec;
      const p = this._activeOneShot.elapsedSec >= this._activeOneShot.maxSec
        ? { finished: true }
        : evaluateAnimationPreset(this._activeOneShot.preset, this._activeOneShot.elapsedSec);
      if (p.finished) {
        this._activeOneShot = null;
      } else {
        presetOffX += p.offsetX * scale;
        presetOffY += p.offsetY * scale;
        presetRot += p.rotation;
        presetSX *= p.scaleX;
        presetSY *= p.scaleY;
        presetAlpha *= p.alphaMul;
        presetFlash = Math.max(presetFlash, p.flash);
        if (p.swayAmp > presetSwayAmp) {
          presetSwayAmp = p.swayAmp;
          presetSwaySpeed = p.swaySpeed;
        }
        if (p.trailStrength > presetTrailStrength) {
          presetTrailStrength = p.trailStrength;
          presetTrailColor = p.trailColor;
        }
      }
    }

    const slideDrop = flags.fadeAnimation === "slide" ? (1 - this.fadeAlpha) * 28 * scale : 0;
    const totalLiftPx = planeResult.liftPixels + hopY + floatY + slideDrop + presetOffY;
    const vl = planeResult.plane.vanishingLine;
    const rollRad = vl?.finite ? vl.rollRad : 0;
    const upX = vl?.finite ? -vl.nx : 0;
    const upY = vl?.finite ? -vl.ny : -1;
    const rightX = vl?.finite ? vl.tx : 1;
    const rightY = vl?.finite ? vl.ty : 0;
    const standeeX = groundX + upX * totalLiftPx + rightX * presetOffX;
    const standeeY = groundY + upY * totalLiftPx + rightY * presetOffX;
    const effectiveAlpha = Math.min(1, Math.max(0, this.fadeAlpha * presetAlpha));

    this._updateCutoutShader(
      dtSec,
      timeSec,
      sceneConfig,
      flags,
      planeResult,
      groundX,
      groundY,
      presetFlash,
      effectiveAlpha,
      presetSwayAmp,
      presetSwaySpeed
    );

    const footAnchorY = Math.min(1.0, Math.max(0.5, Number(flags.footOffsetY) || 0.96));
    const squashY = (1 - this.wobbleSquash * 0.35) * presetSY;
    const squashX = (1 + this.wobbleSquash * 0.25) * presetSX;
    const finalScaleX = scaleX * mirrorSign * flipScaleX * squashX;
    const finalScaleY = scaleY * squashY;
    const finalRot = rollRad + this.wobbleAngle + hopTilt + presetRot;

    if (this.proneProgress <= 0.005) {
      this.sprite.visible = true;
      if (this.proneMesh) this.proneMesh.visible = false;
      this.sprite.anchor.set(0.5, footAnchorY);
      this.sprite.position.set(standeeX, standeeY);
      this.sprite.scale.set(finalScaleX, finalScaleY);
      this.sprite.rotation = finalRot;
      this.sprite.alpha = this._filterMask & 1 ? 1.0 : effectiveAlpha;
    } else {
      const mesh = this._ensureProneMesh();
      this.sprite.visible = false;
      mesh.visible = true;
      mesh.alpha = this._filterMask & 1 ? 1.0 : effectiveAlpha;
      this._updatePronePerspectiveMesh({
        mesh,
        plane: planeResult.plane,
        u: planeResult.u,
        v: planeResult.v,
        standeeX,
        standeeY,
        displayW: displayW * Math.abs(flipScaleX * presetSX),
        displayH: displayH * Math.abs(presetSY),
        mirrorSign,
        proneT: this._easeOutBounceSubtle(this.proneProgress),
        liftPx: totalLiftPx,
        upX,
        upY
      });
    }

    this._updateGhostTrail({
      dtSec,
      timeSec,
      tex,
      standeeX,
      standeeY,
      scaleX: finalScaleX,
      scaleY: finalScaleY,
      rotation: finalRot,
      footAnchorY,
      dx,
      dy,
      frameDist,
      trailStrength: presetTrailStrength,
      trailColor: presetTrailColor,
      effectiveAlpha,
      upX,
      upY,
      rightX,
      rightY,
      worldScale: scale
    });

    this._updateElevationPlumb(groundX, groundY, standeeX, standeeY, planeResult.elevationAboveFloor, scale);
    this._updateSelectionRing(planeResult);
    this._updateDirectionalShadow(sceneConfig, flags, planeResult, displayW, displayH, floatY + hopY + presetOffY, mirrorSign);
    this._updateReflection(timeSec, planeResult, flags, groundX + rightX * presetOffX, groundY + rightY * presetOffX, scaleX * presetSX, scaleY * presetSY, mirrorSign, flipScaleX, totalLiftPx, rollRad, upX, upY);
    this._updateTokenHitArea(displayW, displayH, totalLiftPx);
  }

  _updateSelectionRing(planeResult) {
    const g = this.selectionRingGfx;
    if (!g) return;
    const controlled = Boolean(this.token?.controlled);
    const hovered = Boolean(this.token?.hover);
    if ((!controlled && !hovered) || !planeResult?.plane?.valid) {
      g.visible = false;
      this._lastRingSig = "";
      return;
    }

    const plane = planeResult.plane;
    const worldW = Math.max(0.5, Number(plane.data.worldWidth) || 10);
    const worldH = Math.max(0.5, Number(plane.data.worldHeight) || 12);
    const rSq = Math.max(0.42, Math.max(Number(this.token.document?.width) || 1, Number(this.token.document?.height) || 1) * 0.45);
    const sig = `${plane.id}:${controlled ? 1 : 0}:${hovered ? 1 : 0}:${Math.round(planeResult.u * 200)}:${Math.round(planeResult.v * 200)}:${worldW}:${worldH}:${plane.corners[0].x},${plane.corners[0].y}`;

    g.visible = true;
    this.shadowContainer.visible = true;
    if (sig === this._lastRingSig) return;
    this._lastRingSig = sig;

    const color = controlled ? 0xfbbf24 : 0x38bdf8;
    g.clear();
    g.lineStyle(controlled ? 2.8 : 2, color, controlled ? 0.95 : 0.7);
    g.beginFill(color, controlled ? 0.16 : 0.08);
    let started = false;
    for (let i = 0; i <= 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      const pt = plane.uvToCanvas(
        planeResult.u + (Math.cos(a) * rSq) / worldW,
        planeResult.v + (Math.sin(a) * rSq) / worldH
      );
      if (!pt.valid) continue;
      if (!started) { g.moveTo(pt.x, pt.y); started = true; }
      else g.lineTo(pt.x, pt.y);
    }
    g.endFill();
  }

  _easeOutBounceSubtle(t) {
    if (t >= 1) return 1;
    if (t <= 0) return 0;
    if (t < 0.82) {
      const k = t / 0.82;
      return k * k;
    }
    return 1 - Math.sin(((t - 0.82) / 0.18) * Math.PI) * 0.06;
  }

  _updatePronePerspectiveMesh({ mesh, plane, u, v, standeeX, standeeY, displayW, displayH, mirrorSign, proneT, liftPx, upX = 0, upY = -1 }) {
    const posBuf = mesh.geometry.getBuffer("aVertexPosition");
    const uvBuf = mesh.geometry.getBuffer("aTextureCoord");
    if (!posBuf || !uvBuf) return;

    const verts = posBuf.data;
    const uvs = uvBuf.data;
    const worldW = Math.max(0.5, Number(plane.data.worldWidth) || 10);
    const worldH = Math.max(0.5, Number(plane.data.worldHeight) || 12);
    const pxPerSq = Math.max(4, plane.getLocalPixelsPerSquare(u, v));
    const wSq = displayW / pxPerSq;
    const hSq = displayH / pxPerSq;

    const fallAngle = this.proneDirection >= 0 ? -0.35 : -Math.PI + 0.35;
    const dirX = Math.cos(fallAngle), dirY = Math.sin(fallAngle);
    const perpX = -dirY, perpY = dirX;
    const rightX = -upY;
    const rightY = upX;

    let idx = 0;
    for (let row = 0; row < MESH_SEGMENTS; row++) {
      const ty = row / (MESH_SEGMENTS - 1);
      const heightFrac = 1 - ty;
      for (let col = 0; col < MESH_SEGMENTS; col++) {
        const tx = col / (MESH_SEGMENTS - 1);
        const cx = tx - 0.5;
        const sx = standeeX + rightX * cx * displayW + upX * heightFrac * displayH;
        const sy = standeeY + rightY * cx * displayW + upY * heightFrac * displayH;

        const flatU = u + (dirX * heightFrac * hSq + perpX * cx * wSq) / worldW;
        const flatV = v + (dirY * heightFrac * hSq + perpY * cx * wSq) / worldH;
        const proj = plane.uvToCanvas(flatU, flatV);
        const fx = proj.valid ? (proj.x + upX * liftPx) : sx;
        const fy = proj.valid ? (proj.y + upY * liftPx) : sy;

        const arc = Math.sin(proneT * Math.PI) * heightFrac * displayH * 0.12;
        verts[idx] = sx + (fx - sx) * proneT + upX * arc;
        verts[idx + 1] = sy + (fy - sy) * proneT + upY * arc;
        uvs[idx] = mirrorSign < 0 ? (1 - tx) : tx;
        uvs[idx + 1] = ty;
        idx += 2;
      }
    }

    posBuf.update();
    uvBuf.update();
  }

  _updateGhostTrail({
    dtSec,
    timeSec,
    tex,
    standeeX,
    standeeY,
    scaleX,
    scaleY,
    rotation,
    footAnchorY,
    dx,
    dy,
    frameDist,
    trailStrength,
    trailColor,
    effectiveAlpha,
    upX,
    upY,
    rightX,
    rightY,
    worldScale
  }) {
    const canSpawn = trailStrength > 0.02
      && effectiveAlpha > 0.05
      && this.proneProgress < 0.5
      && tex
      && tex !== PIXI.Texture.EMPTY;

    if (!canSpawn && !this._trailSlots.length) {
      this.trailLayer.visible = false;
      return;
    }

    if (canSpawn) {
      const moving = frameDist > 1.2;
      this._trailSpawnCd -= dtSec;
      if (this._trailSpawnCd <= 0) {
        this._trailSpawnCd = moving ? 0.036 : 0.095;
        let slot = this._trailSlots.find((s) => !s.sprite.visible);
        if (!slot && this._trailSlots.length < MAX_TRAIL_SLOTS) {
          const sprite = new PIXI.Sprite(tex);
          sprite.visible = false;
          this.trailLayer.addChild(sprite);
          slot = { sprite, age: 0, life: 0.4, vx: 0, vy: 0, baseAlpha: 0, baseSX: 1, baseSY: 1 };
          this._trailSlots.push(slot);
        }
        if (!slot) {
          slot = this._trailSlots.reduce((a, b) => (a.age / a.life >= b.age / b.life ? a : b));
        }

        const ws = Math.max(0.35, Math.min(2.0, worldScale || 1));
        let vx = 0;
        let vy = 0;
        if (moving) {
          const inv = 1 / Math.max(1e-4, frameDist);
          vx = (-dx * inv * 22 + upX * 8) * ws;
          vy = (-dy * inv * 22 + upY * 8) * ws;
        } else {
          // Idle aura peels alternating dark silhouettes sideways and slightly upward.
          const side = Math.sin(timeSec * 5.2 + this._trailIdlePhase) >= 0 ? 1 : -1;
          const drift = (20 + 14 * trailStrength) * ws;
          vx = rightX * side * drift + upX * 12 * ws;
          vy = rightY * side * drift + upY * 12 * ws;
        }

        slot.sprite.texture = tex;
        slot.sprite.anchor.set(0.5, footAnchorY);
        slot.sprite.position.set(standeeX, standeeY);
        slot.sprite.rotation = rotation;
        slot.baseSX = scaleX;
        slot.baseSY = scaleY;
        slot.sprite.scale.set(scaleX, scaleY);
        slot.sprite.tint = rgbArrayToInt(hexToRgbArray(trailColor, [0.07, 0.06, 0.16]));
        slot.baseAlpha = Math.min(0.84, trailStrength * (moving ? 0.78 : 0.62)) * effectiveAlpha;
        slot.sprite.alpha = slot.baseAlpha;
        slot.sprite.visible = true;
        slot.age = 0;
        slot.life = moving ? 0.42 : 0.36;
        slot.vx = vx;
        slot.vy = vy;
      }
    }

    let anyAlive = false;
    for (let i = 0; i < this._trailSlots.length; i++) {
      const slot = this._trailSlots[i];
      if (!slot.sprite.visible) continue;
      slot.age += dtSec;
      if (slot.age >= slot.life) {
        slot.sprite.visible = false;
        continue;
      }
      anyAlive = true;
      const t = slot.age / slot.life;
      const fade = (1 - t) * (1 - t);
      const grow = 1 + t * 0.065;
      slot.sprite.alpha = slot.baseAlpha * fade;
      slot.sprite.scale.set(slot.baseSX * grow, slot.baseSY * grow);
      slot.sprite.position.set(
        slot.sprite.position.x + slot.vx * dtSec,
        slot.sprite.position.y + slot.vy * dtSec
      );
    }
    this.trailLayer.visible = anyAlive;
  }

  _updateCutoutShader(dtSec, timeSec, sceneConfig, flags, planeResult, groundX, groundY, extraFlash = 0, effectiveAlpha = this.fadeAlpha, swayAmp = 0, swaySpeed = 1) {
    const defaults = sceneConfig.cutoutDefaults;
    const depthFx = computeDepthEffects(planeResult.depth, sceneConfig.atmosphere);
    const combinedFlash = Math.min(1.0, Math.max(this.hitFlash, extraFlash));
    const scaledSwayAmp = Math.abs(swayAmp) > 0.05
      ? swayAmp * Math.max(0.35, Math.min(1.8, planeResult.scale)) * (1 - this.proneProgress)
      : 0;

    const boilOn = flags.boilLines === "on" || (flags.boilLines !== "off" && Boolean(defaults?.boilEnabled));
    const borderOn = flags.paperBorder === "on" || (flags.paperBorder !== "off" && Boolean(defaults?.paperBorderEnabled));
    const ambientOn = Boolean(sceneConfig.ambientSampling?.enabled);
    const needCutout = borderOn || boilOn || ambientOn || depthFx.hazeAmount > 0.005 || combinedFlash > 0.005 || Math.abs(scaledSwayAmp) > 0.05;
    const needBlur = depthFx.blurRadius > 0.2;

    this._syncCutoutFilterAttachments(needCutout, needBlur);
    if (needBlur && this.dofBlurFilter) this.dofBlurFilter.blur = depthFx.blurRadius;
    if (!needCutout || !this.cutoutFilter) {
      this.sprite.tint = ambientOn ? rgbArrayToInt(this.currentAmbient) : 0xffffff;
      return;
    }
    this.sprite.tint = 0xffffff;

    const u = this.cutoutFilter.uniforms;
    u.uTime = timeSec;

    const boilInt = flags.boilIntensity != null && flags.boilIntensity !== ""
      ? Number(flags.boilIntensity)
      : (Number(defaults?.boilIntensity) || 1.6);
    u.uBoilEnabled = boilOn ? 1.0 : 0.0;
    u.uBoilIntensity = Math.max(0.2, boilInt);
    u.uBoilFps = Math.max(2, Number(defaults?.boilFps) || 8);

    const borderW = Math.max(1, (Number(defaults?.paperBorderWidth) || 3.0) * Math.max(0.5, Math.min(1.8, planeResult.scale)));
    const borderHex = (flags.paperBorder === "on" && flags.paperBorderColor?.trim())
      ? flags.paperBorderColor.trim()
      : (defaults?.paperBorderColor || "#f7f3e8");
    const borderRgb = hexToRgbArray(borderHex, [0.97, 0.95, 0.91]);
    u.uBorderEnabled = borderOn ? 1.0 : 0.0;
    u.uBorderWidth = borderW;
    u.uBorderColor[0] = borderRgb[0]; u.uBorderColor[1] = borderRgb[1]; u.uBorderColor[2] = borderRgb[2];

    u.uSwayAmp = scaledSwayAmp;
    u.uSwaySpeed = Math.max(0.15, Number(swaySpeed) || 1.0);
    // Keep enough filter padding so waving top corners never clip against the filter frame.
    this.cutoutFilter.padding = Math.ceil((borderOn ? borderW : 0) + (boilOn ? boilInt * 2.5 : 0) + Math.abs(scaledSwayAmp) + 6);

    if (ambientOn) {
      if (Math.hypot(groundX - this._ambientLastX, groundY - this._ambientLastY) > 2 || (timeSec - this._ambientLastSampleTime) >= 0.1) {
        this._ambientLastSampleTime = timeSec;
        this._ambientLastX = groundX;
        this._ambientLastY = groundY;
        this._targetAmbient = this.stage.ambientSampler.computeTokenAmbientColor({
          canvasX: groundX,
          canvasY: groundY,
          plane: planeResult.plane,
          u: planeResult.u,
          v: planeResult.v,
          sceneConfig,
          timeSec
        });
      }
      const lerp = Math.min(1, dtSec * 8.5);
      this.currentAmbient[0] += (this._targetAmbient[0] - this.currentAmbient[0]) * lerp;
      this.currentAmbient[1] += (this._targetAmbient[1] - this.currentAmbient[1]) * lerp;
      this.currentAmbient[2] += (this._targetAmbient[2] - this.currentAmbient[2]) * lerp;
    }

    u.uAmbientColor[0] = this.currentAmbient[0];
    u.uAmbientColor[1] = this.currentAmbient[1];
    u.uAmbientColor[2] = this.currentAmbient[2];
    u.uAmbientStrength = ambientOn ? 1.0 : 0.0;

    const hzRgb = hexToRgbArray(sceneConfig.atmosphere?.horizonColor || "#9eb4c8", [0.62, 0.71, 0.78]);
    u.uHorizonColor[0] = hzRgb[0]; u.uHorizonColor[1] = hzRgb[1]; u.uHorizonColor[2] = hzRgb[2];
    u.uHazeAmount = depthFx.hazeAmount;
    u.uHitFlash = combinedFlash;
    u.uFadeAlpha = effectiveAlpha;
  }

  _updateElevationPlumb(groundX, groundY, standeeX, standeeY, elevationAboveFloor, scale) {
    const g = this.elevationPlumbGfx;
    const dist = Math.hypot(groundX - standeeX, groundY - standeeY);
    if (elevationAboveFloor <= 0.5 || dist < 14 || this.fadeAlpha <= 0.05) {
      g.visible = false;
      this._lastPlumbSig = "";
      return;
    }
    const sig = `${Math.round(groundX)}:${Math.round(groundY)}:${Math.round(standeeX)}:${Math.round(standeeY)}:${Math.round(scale * 50)}:${Math.round(this.fadeAlpha * 20)}`;
    g.visible = true;
    if (sig === this._lastPlumbSig) return;
    this._lastPlumbSig = sig;

    g.clear();
    const dash = Math.max(4, 7 * scale);
    const dx = (groundX - standeeX) / dist;
    const dy = (groundY - standeeY) / dist;
    g.lineStyle(Math.max(1.2, 1.8 * scale), 0x7dd3fc, 0.55 * this.fadeAlpha);
    for (let d = 4; d < dist - 4; d += dash * 2) {
      const dEnd = Math.min(dist - 4, d + dash);
      g.moveTo(standeeX + dx * d, standeeY + dy * d);
      g.lineTo(standeeX + dx * dEnd, standeeY + dy * dEnd);
    }
    g.lineStyle(1.5, 0x38bdf8, 0.65 * this.fadeAlpha);
    g.drawEllipse(groundX, groundY, Math.max(6, 14 * scale), Math.max(3, 5 * scale));
  }

  _updateDirectionalShadow(sceneConfig, flags, planeResult, displayW, displayH, transientLiftPx, mirrorSign = 1) {
    const showRing = Boolean(this.selectionRingGfx?.visible);
    if (!sceneConfig.sun?.enabled || flags.castShadow === false || this.fadeAlpha <= 0.02) {
      if (this.shadowMesh) this.shadowMesh.visible = false;
      this.shadowContainer.visible = showRing;
      return;
    }

    const pxPerElev = Math.max(1, Number(planeResult.plane.data.pixelsPerElevation) || 16);
    const effectiveElev = planeResult.elevationAboveFloor + transientLiftPx / Math.max(1, pxPerElev * planeResult.scale);
    const shadow = computeDirectionalShadow({
      plane: planeResult.plane,
      u: planeResult.u,
      v: planeResult.v,
      elevationAboveFloor: effectiveElev,
      cutoutWidthPx: displayW,
      cutoutHeightPx: displayH * (1 - this.proneProgress * 0.72),
      sunConfig: sceneConfig.sun
    });

    if (!shadow) {
      if (this.shadowMesh) this.shadowMesh.visible = false;
      this.shadowContainer.visible = showRing;
      return;
    }

    const mesh = this._ensureShadowMesh();
    mesh.visible = true;
    this.shadowContainer.visible = true;

    const [pTL, pTR, pBR, pBL] = shadow.corners;
    const posBuf = mesh.geometry.getBuffer("aVertexPosition");
    const uvBuf = mesh.geometry.getBuffer("aTextureCoord");
    if (posBuf && uvBuf) {
      const data = posBuf.data;
      const uvs = uvBuf.data;
      let idx = 0;
      for (let row = 0; row < 3; row++) {
        const ty = row / 2;
        const lx = pTL.x + (pBL.x - pTL.x) * ty, ly = pTL.y + (pBL.y - pTL.y) * ty;
        const rx = pTR.x + (pBR.x - pTR.x) * ty, ry = pTR.y + (pBR.y - pTR.y) * ty;
        for (let col = 0; col < 3; col++) {
          const tx = col / 2;
          data[idx] = lx + (rx - lx) * tx;
          data[idx + 1] = ly + (ry - ly) * tx;
          uvs[idx] = mirrorSign < 0 ? (1 - tx) : tx;
          uvs[idx + 1] = ty;
          idx += 2;
        }
      }
      posBuf.update();
      uvBuf.update();
    }

    if (this.shadowSilhouetteFilter) {
      const [sr, sg, sb] = hexToRgbArray(sceneConfig.sun.color || "#090d1a", [0.035, 0.05, 0.1]);
      const u = this.shadowSilhouetteFilter.uniforms;
      u.uShadowColor[0] = sr; u.uShadowColor[1] = sg; u.uShadowColor[2] = sb;
      u.uShadowAlpha = shadow.alpha * this.fadeAlpha;
    }

    const wantBlur = shadow.blur > 0.35;
    if (wantBlur !== this._shadowBlurAttached) {
      this._shadowBlurAttached = wantBlur;
      mesh.filters = wantBlur
        ? [this.shadowSilhouetteFilter, this.shadowBlurFilter].filter(Boolean)
        : (this.shadowSilhouetteFilter ? [this.shadowSilhouetteFilter] : null);
    }
    if (wantBlur && this.shadowBlurFilter) this.shadowBlurFilter.blur = shadow.blur;
  }

  _updateReflection(timeSec, planeResult, flags, groundX, groundY, scaleX, scaleY, mirrorSign, flipScaleX, totalLiftPx, rollRad = 0, upX = 0, upY = -1) {
    const refl = planeResult.plane.data.reflection;
    const mode = reflectionTypeToMode(refl?.type);

    if (!refl?.enabled || mode <= 0 || flags.castReflection === false || this.proneProgress > 0.7 || this.fadeAlpha <= 0.02) {
      this.reflectionContainer.visible = false;
      return;
    }

    const liftFade = 1 / (1 + Math.max(0, planeResult.elevationAboveFloor) * 0.08);
    if (liftFade < 0.06) {
      this.reflectionContainer.visible = false;
      return;
    }

    const reflSprite = this._ensureReflectionSprite();
    this.reflectionContainer.visible = true;

    const drop = Math.min(80, totalLiftPx * 0.55);
    reflSprite.anchor.set(0.5, Math.min(1.0, Math.max(0.5, Number(flags.footOffsetY) || 0.96)));
    reflSprite.position.set(groundX - upX * drop, groundY - upY * drop);
    reflSprite.scale.set(scaleX * mirrorSign * flipScaleX, -scaleY * 0.82);
    reflSprite.rotation = rollRad - this.wobbleAngle * 0.65;

    if (this.reflectionFilter) {
      const u = this.reflectionFilter.uniforms;
      u.uTime = timeSec;
      u.uMode = mode;
      u.uOpacity = (Number(refl.opacity) ?? 0.46) * liftFade * this.fadeAlpha * (1 - this.proneProgress);
      u.uRippleSpeed = Number(refl.rippleSpeed) || 1.2;
      u.uRippleStrength = Number(refl.rippleStrength) || 1.0;
      const tintRgb = hexToRgbArray(refl.tint || "#c5dff8", [0.77, 0.87, 0.97]);
      u.uTint[0] = tintRgb[0]; u.uTint[1] = tintRgb[1]; u.uTint[2] = tintRgb[2];
    }

    const blurAmt = Math.max(0, Number(refl.blur) || 0);
    const wantBlur = blurAmt > 0.25;
    if (wantBlur !== this._reflBlurAttached) {
      this._reflBlurAttached = wantBlur;
      reflSprite.filters = wantBlur
        ? [this.reflectionFilter, this.reflectionBlurFilter].filter(Boolean)
        : (this.reflectionFilter ? [this.reflectionFilter] : null);
    }
    if (wantBlur && this.reflectionBlurFilter) this.reflectionBlurFilter.blur = blurAmt;
  }

  _updateTokenHitArea(displayW, displayH, totalLiftPx) {
    if (!this.token || this.token.destroyed) return;
    if (!Number.isFinite(displayW) || !Number.isFinite(displayH) || !Number.isFinite(totalLiftPx)) return;
    const tw = this.token.w || 100;
    const th = this.token.h || 100;
    const halfW = Math.max(tw * 0.5, displayW * 0.5);
    const minX = tw * 0.5 - halfW;
    const topY = th * 0.5 - totalLiftPx - displayH * (1 - this.proneProgress * 0.65);
    const rectH = Math.max(th, Math.max(th, th * 0.5 + 16) - topY);

    if (this.token.hitArea instanceof PIXI.Rectangle) {
      this.token.hitArea.x = minX;
      this.token.hitArea.y = topY;
      this.token.hitArea.width = halfW * 2;
      this.token.hitArea.height = rectH;
    } else {
      this.token.hitArea = new PIXI.Rectangle(minX, topY, halfW * 2, rectH);
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.suppressNativeMesh(false);

    this.sprite.filters = null;
    if (this.proneMesh) this.proneMesh.filters = null;
    if (this.shadowMesh) this.shadowMesh.filters = null;
    if (this.reflectionSprite) this.reflectionSprite.filters = null;

    this.standeeContainer.parent?.removeChild(this.standeeContainer);
    this.shadowContainer.parent?.removeChild(this.shadowContainer);
    this.reflectionContainer.parent?.removeChild(this.reflectionContainer);

    this._trailSlots = [];
    this.standeeContainer.destroy({ children: true });
    this.shadowContainer.destroy({ children: true });
    this.reflectionContainer.destroy({ children: true });
  }
}
