# Stagecraft 2.5D

A photo projection and paper-cutout engine for Foundry VTT v13+. Project perspective floor planes onto any photo or illustration and turn actors into 2.5D standees with shadows, reflections, lighting, and depth occlusion.

## Features

- Drag-and-drop setup for background photos, foreground PNG cutouts, and one-click standee actors.
- Front and back token slots in the Appearance tab with foot anchors, cardstock borders, and automatic facing swaps.
- Foreground occlusion via traced canvas polygons or PNG masks with depth lines and height caps, letting tokens walk behind objects or fly over low cover.
- Linked flat and sloped planes for stairs, ramps, and rooftops with native v13 elevation and grounded shadows.
- Ambient photo color sampling, horizon haze, depth-of-field blur, directional sun shadows, and 3D plane lights.
- Per-plane surface reflections for water, marble, wet streets, and polished floors.
- Cutout animations for card flips, prone flattening, damage wobble, waypoint hopping, line boil, floating, and fades.
- Orthographic top-down minimap for moving tokens, measuring distances, and projecting area templates live onto the floor plane.

## Installation

Install like any other Foundry module, then enable **Stagecraft 2.5D** in your world's **Manage Modules** dialog.

<details>
<summary>Manual / Symlink Installation</summary>

Copy or symlink the `stagecraft-25d` folder into your Foundry VTT `Data/modules/` directory:

```powershell
# Windows symlink (run in elevated PowerShell)
New-Item -ItemType SymbolicLink -Path "$env:LOCALAPPDATA\FoundryVTT\Data\modules\stagecraft-25d" -Target "C:\path\to\stagecraft-25d"
```

</details>

## Macro API

```js
const sc = game.modules.get("stagecraft-25d").api;

sc.openStudio();                                       // Open the 2.5D Studio panel
sc.openMinimap();                                      // Open the orthographic minimap
sc.triggerHitWobble(canvas.tokens.controlled[0], 1.2); // Trigger hit wobble
sc.triggerFade(canvas.tokens.controlled[0], 0);        // Fade cutout out
```

## Testing

```powershell
node --test tests/stagecraft.test.mjs
```
