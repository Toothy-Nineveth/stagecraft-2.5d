# Stagecraft 2.5D — Photo Projection & Paper Cutout Engine (Foundry VTT v13+)

Project an adjustable perspective floor plane onto **any photograph or background illustration** inside Foundry VTT v13+ and turn every actor into a reactive 2.5D paper-cutout standee that scales, occludes, casts directional sun shadows, reflects in water or marble, matches the photo's ambient lighting, and animates across the scene.

## Key Features

- **Drag & Drop Image Projection**: Drag any image from your desktop onto the Foundry canvas to set it as a photo scene with an auto-projected floor plane, drop a transparent PNG as a foreground occlusion cutout, or create a new Paper-Cutout Actor & Token in one click.
- **Prototype Token & Token Config Standee Slots**: Adds dedicated **Projection Cutout Image (Front)**, optional **Back-Facing Image** (auto-shown when walking toward the vanishing point), artwork facing, foot baseline anchor, cardstock border, boiler lines, floating animation, fade-in/out, and prone/shadow/reflection toggles right in the Appearance tab.
- **Foreground Occlusion Cutouts (Depth Masks)**: Trace polygons over parked cars, lampposts, or building corners directly on the canvas (crops live pixels from the background photo with optional soft feathering!) or drop transparent PNG cutouts, assign a Y-depth line + height cap, and watch tokens walk behind objects, pop in front past the line, or fly *over* short cars while still passing *behind* tall buildings.
- **Atmospheric Depth & Lens Blur (DoF)**: Auto-samples horizon color from the photo for distance-based atmospheric haze, plus Gaussian lens blur toward the vanishing point and extreme camera foreground.
- **Linked Multi-Planes & True Elevation**: Stack and link multiple flat or sloped planes (curbs, stairs, ramps, balconies, rooftops) with Foundry v13+ native elevation & `Ctrl + Scroll` waypoint elevation — flying/jumping tokens lift vertically off the floor with a subtle plumb guide while their silhouette shadow remains pinned to the floor below, shrinking and softening as they rise.
- **Ambient Color Sampling (Light-Matching)**: Samples underlying photo pixels around each token's feet combined with Foundry's ambient lights, v13 darkness-emitting tokens, and custom 3D Plane Light sources (torch/neon/pulse flicker & darkness zones).
- **Paper-Cutout Tactility & Cut-in Animations**:
  - Snappy horizontal card-flip facing & back-facing image swap
  - Physical **Prone** perspective flattening (hinges cardboard cutout flat onto the floor plane)
  - Springy cardboard hit wobble on damage + subtle tilt on selection
  - Tabletop "piece hop" along Foundry v13's multi-waypoint drag path
  - **Boiler Lines** (animated time-quantized line boil across cutout edges), **Floating** bobbing cut-in, and smooth **Fade-In / Fade-Out**
- **Surface Reflections**: Per-plane reflection toggle with **Water** (animated ripples), **Reflective Floor**, **Marble** (veined sheen), and **Wet Street** (rain puddles).
- **Directional Sun Shadows**: Real silhouette shadows projected onto the floor plane with adjustable Sun Azimuth, Altitude, Opacity, Softness, and Tint.
- **Orthographic Tactical Minimap**: Unwarps any perspective plane into a clean top-down grid for moving tokens, measuring multi-waypoint distances with a Ruler, and placing Circle/Cone/Square/Ray Area Markers — all projecting LIVE in true perspective onto the 3D floor plane!

## Installation (Foundry VTT v13+)

Copy (or symlink) the `stagecraft-25d` folder into your Foundry VTT `Data/modules/` directory:

```powershell
# Example Windows symlink (run in elevated PowerShell):
New-Item -ItemType SymbolicLink -Path "$env:LOCALAPPDATA\FoundryVTT\Data\modules\stagecraft-25d" -Target "C:\Users\Nicholai-PC\.gemini\antigravity\scratch\stagecraft-25d"
```

Then enable **Stagecraft 2.5D — Photo Projection & Paper Cutout Engine** in your world's **Manage Modules** dialog.

## Macro API

```js
const sc = game.modules.get("stagecraft-25d").api;
sc.openStudio();                           // Open the GM 2.5D Studio panel
sc.openMinimap();                          // Open the Orthographic Tactical Minimap
sc.triggerHitWobble(canvas.tokens.controlled[0], 1.2); // Trigger cardboard hit wobble
sc.triggerFade(canvas.tokens.controlled[0], 0);        // Fade cutout out smoothly
```

## Running Automated Verification Tests

```powershell
node --test tests/stagecraft.test.mjs
```
