# Client-side reprojection (proof of concept)

The server sends colour, depth and camera for each frame, as it does today. This example warps the latest server frame to the local camera with WebGPU on every display frame, so the displayed frame rate no longer depends on how often frames arrive. When the camera stops, the full-quality server frame replaces the warped one.

It uses only the viewer's public API and changes nothing under `packages/`.

## Prerequisites

- **Node** 22.13 or newer (`.nvmrc` pins 22.22.2) and Yarn 4 through Corepack.
- **A browser with WebGPU.** Only Chrome has been tested. Without WebGPU the page shows the plain SDK image and says so; there is no WebGL2 fallback.
- **A GPU is strongly recommended.** On a machine without one, Chrome can run WebGPU on its software rasteriser if started with the flags below. The example then renders at half resolution with a coarser mesh, and its display rate says little about a real GPU.

  ```sh
  google-chrome --enable-unsafe-webgpu --ignore-gpu-blocklist \
    --use-gl=angle --use-angle=swiftshader \
    --enable-features=Vulkan,VulkanFromANGLE --use-vulkan=swiftshader
  ```

- **A Vertex stream key** for the scene to open, and the environment it belongs to.

## Install and build

Run from the repository root. The example imports the locally built viewer package.

```sh
yarn install
yarn lerna run build --scope @vertexvis/viewer --include-dependencies
```

The Stencil build rewrites some tracked generated files under `packages/`. Run `git checkout -- packages/` afterwards if you do not want them in your working tree.

## Run

```sh
node examples/reprojection-poc/start.mjs --stream-key <key>
```

Then open <http://127.0.0.1:8088/examples/reprojection-poc/>.

| Option                   | Meaning                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `--stream-key <key>`     | Stream key of the scene. Falls back to the `VERTEX_STREAM_KEY` environment variable, which keeps the key out of shell history. |
| `--env <name>`           | `platdev` (default), `platstaging` or `platprod`.                                                                              |
| `--api-host <url>`       | Override the API host of the environment.                                                                                      |
| `--rendering-host <url>` | Override the rendering host of the environment.                                                                                |
| `--port <number>`        | Port to serve on. Default 8088.                                                                                                |
| `--host <address>`       | Address to bind. Default `127.0.0.1`.                                                                                          |

`start.mjs` serves the repository through Vite, like `yarn examples:start`, and hands the key to the page from memory. The key is not written to any file and is not part of the page URL. Anyone who can reach the port can read the key, so keep the default host unless you mean to share it.

Opened through `yarn examples:start` instead, the page has no key and only shows the command above.

## Controls

Drag to orbit, drag with Shift or the right button to pan, and use the wheel to dolly.

| Control            | What it does                                                                                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **View**           | `Today` shows the plain SDK image, one image per keyframe. `Reprojected` shows the warped view. `Side by side` shows both, driven by the same camera.                                                                   |
| **Keyframes/s**    | Limits how many server frames are used while the camera moves, by ignoring the rest. `All` uses every frame. Frames that arrive at rest are always used.                                                                |
| **Holes: Show**    | Colours the pixels the latest keyframe could not supply: cyan from cached keyframes, orange and red from neighbour fill, magenta where no keyframe has data (pale magenta where the frame's edge was carried outwards). |
| **Keyframe cache** | Draws up to three earlier keyframes, at least 6° apart, behind the latest one. The cache is emptied when the scene content changes.                                                                                     |
| **Neighbour fill** | Covers gaps at depth jumps with the colour from the far side of the jump. When off, those gaps are drawn in the background colour.                                                                                      |
| **Close range**    | `Surface and fill fixes` and `Camera prediction`, both on by default. See [Close range](#close-range). Switch them off to see the view without them.                                                                    |
| **Motion**         | `Pointer` leaves the camera to you. The other entries move it at a fixed speed, for repeatable comparisons.                                                                                                             |
| **Fit**            | Asks the viewer to frame the whole scene.                                                                                                                                                                               |
| **Mesh step**      | Depth samples per mesh cell. `Auto` picks the finest step that fits the renderer's budget.                                                                                                                              |
| **Output**         | Resolution of the warped view. `Auto` is 100% on a GPU and 50% on a software rasteriser.                                                                                                                                |

## Readout

| Row                                    | Meaning                                                                                                                                                                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Display**                            | Frames drawn per second by the reprojected view. In `Side by side` it also gives today's rate, which is the number of keyframes used.                                                                                                |
| **Keyframes**                          | Server frames received per second and how many of them were used.                                                                                                                                                                    |
| **Keyframe age**                       | How far behind the local camera the displayed keyframe's view is, and how long ago that keyframe arrived.                                                                                                                            |
| **Warp**                               | Angle between the keyframe's view and the current view, and the keyframe's sequence number. `none` means the server image is shown unwarped.                                                                                         |
| **Prediction**                         | How far ahead of the camera the server is asked to draw, how much of the current motion is carried on to get there, and the measured time from sending a camera to having its frame ready.                                           |
| **Server frame**                       | Size the server rendered the frame at and its scale against the viewport.                                                                                                                                                            |
| **Image**                              | Size of the cropped image that was sent, and the bytes of colour and of depth.                                                                                                                                                       |
| **Holes**                              | Share of displayed pixels that the latest keyframe did not supply, split into the four rows below it.                                                                                                                                |
| **cache, geometry**                    | Geometry that only a cached keyframe saw.                                                                                                                                                                                            |
| **cache, empty**                       | Empty background taken from a cached keyframe. Stays at zero while the surface and fill fixes are on.                                                                                                                                |
| **neighbour fill** / **left unfilled** | Gaps at depth jumps that no keyframe saw, filled from the far neighbour or left as background.                                                                                                                                       |
| **off frame**                          | Pixels outside every keyframe's frame, drawn from the frame's outermost texels where a surface runs off the frame, otherwise in the background colour.                                                                               |
| **Surfaces**                           | Share of the latest keyframe's mesh that is steep to the view but was kept as a surface, and the share cut as a depth jump.                                                                                                          |
| **Depth sent**                         | How many frames carried their own depth, counted separately while the camera moves and at rest.                                                                                                                                      |
| **Depth agreement**                    | Median distance, in pixels, between where depth samples of one keyframe land in another keyframe and where that keyframe's own depth puts them. Small values mean the SDK's camera and near and far planes match the server's depth. |
| **Renderer**                           | Size of the warped view, keyframes and triangles drawn, and the WebGPU adapter.                                                                                                                                                      |
| **Limiter**                            | The current keyframe limit.                                                                                                                                                                                                          |

## Close range

With the camera near the model, the same turn of the camera moves the eye much further against the nearest geometry than it does from a fitted view, so every weakness of the warp grows. Two groups of changes address that, each with a toggle so the effect can be seen.

**Camera prediction.** The server is asked for the view the camera is heading for: the camera carried on for one round trip plus half the time between keyframes. A keyframe then arrives showing roughly the view the camera has by then, instead of the view it had one round trip earlier. When the camera stops or the interaction ends, the camera itself is sent.

How much of the motion to carry on is learned while dragging. The prediction is a weighted sum of the camera's motion over the last 60 ms and over the 60 ms before that, and the weights are the ones that would have best predicted the last few seconds. A steady orbit ends up carried on in full. A drag that keeps changing speed and direction ends up carried on by about half, because the rest of it could not have been foreseen, and carrying it on in full overshoots.

**Surface and fill fixes.**

- **Steep surfaces are kept.** A depth step of more than six texel footprints used to count as a jump between two surfaces, which also cut up one surface seen at a shallow angle (a fuselage seen along its length). A steep step is now kept as surface when its neighbours continue it in a straight line.
- **The frame's edge is carried outwards.** Where a surface runs along the edge of the server's frame for at least eight texels, its outermost texels are extended at their own depth, so a model that overflows the frame does not end in a band of background.
- **Fill follows the far surface.** A gap between two surfaces takes the far side's colour texel by texel along the gap, not one colour per mesh cell. A gap at a silhouette against empty space is drawn as background.
- **Cached keyframes claim no empty space.** That an earlier view saw nothing in some direction only holds for a camera turning on the spot.

## Known limitations

- **Not measured on a GPU.** Development ran on a software rasteriser. The path a hardware adapter takes (full resolution, finer mesh) has not been run.
- **No WebGL2 fallback.**
- **What no keyframe saw is guessed.** Gaps are filled from the far neighbour, from the frame's edge or with the background colour. Inside a model, or close enough that parts pass in front of each other quickly, the guess is often wrong.
- **Shading does not follow the camera.** The server lights the model from the camera, so a warped or cached keyframe keeps the brightness of the view it was drawn for. Cached keyframes show as patches of a different brightness.
- **Keyframes are low resolution while the camera moves.** The server sent them at 0.35 to 0.5 scale in the scenes tried, so silhouettes are stepped, surfaces seen at a shallow angle have few texels to stretch, and close to the model this is the largest remaining difference from the server's own frame.
- **Prediction cannot foresee a change of direction.** A drag that reverses or changes speed within a round trip is predicted cautiously and gains much less than a steady orbit.
- **One depth per pixel.** Whatever lies behind a transparent part moves with the transparent part.
- **Some frames sent after the camera stops carry no depth**, including the final one in every case observed. The next interaction starts warping from the last frame that did.
- **Untested:** orthographic cameras, cross-sections, scene changes during an interaction, touch input, and browsers other than Chrome.
- **Its own camera controls.** The viewer's built-in camera controls are switched off, and the example sends the local camera to the server itself.
- **Outside the repository's checks.** `yarn lint` and `yarn test:ci` do not cover this folder. Typecheck it with `yarn tsc -p examples/reprojection-poc`.
