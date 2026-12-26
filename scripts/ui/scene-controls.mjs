// v13 getSceneControlButtons uses records not arrays, don't .push() lmao

import { EDITOR_MODES } from "../core/constants.mjs";
import { getSceneConfig, saveSceneConfig } from "../core/scene-data.mjs";

export function registerSceneControlButtons(controller) {
  Hooks.on("getSceneControlButtons", (controls) => {
    const tokenControls = controls?.tokens;
    if (!tokenControls?.tools) return;

    const base = Object.keys(tokenControls.tools).length + 10;
    const activeMode = controller.canvasEditor?.mode ?? EDITOR_MODES.NONE;

    tokenControls.tools["stagecraft-minimap"] = {
      name: "stagecraft-minimap",
      title: "STAGECRAFT.Controls.OpenMinimap",
      icon: "fa-solid fa-map-location-dot",
      order: base,
      button: true,
      visible: true,
      onChange: () => controller.toggleMinimap()
    };

    if (!game?.user?.isGM) return;

    tokenControls.tools["stagecraft-studio"] = {
      name: "stagecraft-studio",
      title: "STAGECRAFT.Controls.OpenStudio",
      icon: "fa-solid fa-cube",
      order: base + 1,
      button: true,
      visible: true,
      onChange: () => controller.toggleStudio()
    };

    tokenControls.tools["stagecraft-toggle"] = {
      name: "stagecraft-toggle",
      title: "STAGECRAFT.Controls.ToggleEnabled",
      icon: "fa-solid fa-eye",
      order: base + 2,
      toggle: true,
      active: Boolean(getSceneConfig(canvas?.scene)?.enabled),
      visible: true,
      onChange: async (_ev, active) => {
        if (!canvas?.scene) return;
        const cfg = getSceneConfig(canvas.scene);
        cfg.enabled = typeof active === "boolean" ? active : !cfg.enabled;
        await saveSceneConfig(cfg, canvas.scene);
      }
    };

    tokenControls.tools["stagecraft-edit-planes"] = {
      name: "stagecraft-edit-planes",
      title: "STAGECRAFT.Controls.EditPlanes",
      icon: "fa-solid fa-vector-square",
      order: base + 3,
      toggle: true,
      active: activeMode === EDITOR_MODES.PLANE,
      visible: true,
      onChange: (_ev, active) => controller.setEditorMode(active ? EDITOR_MODES.PLANE : EDITOR_MODES.NONE)
    };

    tokenControls.tools["stagecraft-edit-masks"] = {
      name: "stagecraft-edit-masks",
      title: "STAGECRAFT.Controls.EditMasks",
      icon: "fa-solid fa-layer-group",
      order: base + 4,
      toggle: true,
      active: activeMode === EDITOR_MODES.MASK_EDIT || activeMode === EDITOR_MODES.MASK_POLYGON,
      visible: true,
      onChange: (_ev, active) => controller.setEditorMode(active ? EDITOR_MODES.MASK_EDIT : EDITOR_MODES.NONE)
    };

    tokenControls.tools["stagecraft-place-lights"] = {
      name: "stagecraft-place-lights",
      title: "STAGECRAFT.Controls.PlaceLights",
      icon: "fa-solid fa-lightbulb",
      order: base + 5,
      toggle: true,
      active: activeMode === EDITOR_MODES.LIGHT,
      visible: true,
      onChange: (_ev, active) => controller.setEditorMode(active ? EDITOR_MODES.LIGHT : EDITOR_MODES.NONE)
    };
  });
}
