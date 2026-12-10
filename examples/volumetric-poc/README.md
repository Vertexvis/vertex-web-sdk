# Volumetric surfel client (proof of concept)

The server keeps rendering images, as it does today, but the client asks for orthographic colour and linear-depth captures of its own choosing, at most about four a second. It fuses them into a cloud of surfels (small oriented discs) on the GPU and draws that cloud from the user's own perspective camera on every display frame. Camera movement never waits for the server: the server only adds detail and fills gaps.

This is stage 1 of the design in `volumetric-surfel-cache.md` and `volumetric-client-overview.md` (not in this repository). No polygon data reaches the client, the server is unchanged, and the example uses only the viewer's public API, so nothing under `packages/` changes.

## Prerequisites

- **Node** 22.13 or newer (`.nvmrc` pins 22.22.2) and Yarn 4 through Corepack.
- **A browser with WebGPU.** Only Chrome has been tested. Without WebGPU the page says so; there is no fallback.
- **A GPU is strongly recommended.** On a machine without one, Chrome can run WebGPU on its SwiftShader software rasteriser if started with the flags below. The page then uses a smaller cloud (400 k surfels), 768² captures and a half-resolution view, and its frame rate says nothing about a real GPU. The page must come from `http://127.0.0.1` or `localhost`: WebGPU is only offered to secure contexts.

  ```sh
  google-chrome --enable-unsafe-webgpu --ignore-gpu-blocklist \
    --enable-unsafe-swiftshader --use-angle=swiftshader \
    --enable-features=Vulkan --use-vulkan=swiftshader
  ```

- **A Vertex stream key** for the scene to open, and the environment it belongs to. Without one, the example opens the public example scene that the other examples use.

## Install, build and run

Run from the repository root. The example imports the locally built viewer package.

```sh
yarn install
yarn lerna run build --scope @vertexvis/viewer --include-dependencies
node examples/volumetric-poc/start.mjs
```

That opens the public example scene. For another scene, pass `--stream-key <key>` and the scene's `--env`.

Then open <http://127.0.0.1:8088/examples/volumetric-poc/>.

`start.mjs` takes `--stream-key` (or the `VERTEX_STREAM_KEY` environment variable), `--env`, `--api-host`, `--rendering-host`, `--port` and `--host`; `--help` lists them. With no key it uses `DEFAULT_STREAM_KEY` and `DEFAULT_ENV` from `examples/helpers.js`. With a key, `--env` defaults to `platdev`. It serves the repository through Vite and hands the key to the page from memory, so the key is not written to any file and is not part of the page URL. Anyone who can reach the port can read the key, so keep the default host unless you mean to share it. Note that the viewer itself logs the stream URL, which contains the key, to the browser console.

## What happens

1. The stream is opened with an orthographic camera. The first frame gives the scene's bounding box, which fixes the cloud's quantisation box (the box plus a 10% margin) and frames the user's camera.
2. Six **overview captures** along the axes, each fitted to the bounding sphere and fused at every second pixel, give a coarse layer of the whole exterior. The session's first frame is fused as the first capture. After a flush, one **view capture** goes first instead: straight along the user's view, matched to the median depth the view showed before the flush, so what the user is looking at is back after one round trip. A view or overview capture that fails is asked for again, twice at most.
3. After that, every capture slot (at most `Captures/s` a second, one capture in flight) draws the cloud from the user's camera at 128 pixels wide and reads back, per pixel, whether a surfel covers it and how its size compares with a display pixel. Empty pixels walled in by surfels count as **holes**; surfels more than 1.6 times too large count as **coarse**. Two kinds of need are dropped because no capture can fix them. A hole is dropped when every step of its view ray through the scene's bounds lies where one of the last 16 captures saw empty space: that is a gap between parts, not a missing surface. A need pixel with no need among its eight neighbours is dropped as a sliver seen through a gap. While the camera moves, this is done for where the camera is predicted to be when the capture arrives (measured latency plus half a slot).
4. If the view needs more than 1%, a **focus capture** is aimed at the capture-sized window of the view with the most need, sized so a capture pixel matches a display pixel at that depth. A capture matched to the window's median depth leaves nearer surfaces coarse, so once a window has been tried it is tried again matched to the nearer half of its need, then the nearer quarter. Captures already tried for this view are skipped, so gaps that are really empty space (holes through parts) do not cause a loop. Every focus capture looks along the user's line of sight through its window. When all three have been tried and the window's need lies on a surface seen at a grazing angle (the mean normal of its need, from the scoring render, facing the view at under cos 50°), one **tilted capture** turns the direction towards that normal by at most 45°, keeping the target and size. Fusion drops samples below facing 0.15 and samples a grazing slope sparsely, so a straight capture cannot fill such a surface. Otherwise the planner reports `converged` and the server is left alone. It also stops, with `converged (captures stopped helping)`, after three focus captures in a row that did not lower the view's need by a tenth; moving the camera starts it again.

Each capture is fused in four GPU passes:

- **Index map.** The cloud is drawn from the capture's camera, writing each pixel's surfel slot. Each surfel is drawn as its ellipse, in its own plane, and only where that lies at the depth the capture has for the pixel (within 0.35 × the ellipse's length + 1 pixel + 4 depth steps of the surfel's plane). Where several remain, the one whose centre is nearest wins, covered surfels last. So the map holds the surfel on the surface the capture sees, not whatever nearer part overlaps the pixel.
- **Associate.** One thread per capture sample unprojects it to a world point, estimates a normal from its neighbours, and looks in the 3 × 3 pixels around it for a surfel whose ellipse contains the sample, with the same plane tolerance and normals within 60°, preferring surfels that are not covered. A neighbour counts as the same surface when its depth step is small or when it lies on a line with the opposite neighbour, so steep but smooth surfaces keep their normals. A match within about 1.5 times the sample's size is confirmed, and its normal is averaged with the sample's. A sample about 1.5 times finer or more, across or along the slope, than the surfel it lands on is inserted as a new surfel, and the old one is flagged _covered_: it stays as backing and is drawn pushed back along the view ray by twice its ellipse's length. With no match the sample is inserted.
  A sample on a surface seen at an angle is an ellipse: its radius is 0.71 capture pixels across the slope and that divided by the facing cosine (at most 6.7 times) along it, so neighbouring samples overlap without growing sideways. Samples within two pixels of the background or a depth step take their colour from antialiased or JPEG-ringed pixels, so they stretch at most twice and take their colour from the cleanest pixel of the same surface within three pixels. Each surfel keeps a colour quality beside its colour (0.2 next to an edge, 0.6 two pixels away, 1 clear of it, times 0.8 when borrowed from a neighbour). A confirming sample of similar size replaces the colour when its quality is clearly higher, blends into it when about equal, and leaves it alone when lower.
  A surfel is never made finer than the user's view can show. Where a capture has two or more samples across one display pixel of the view it was planned for (at the sample's distance from the eye), the centre sample of a block of 2, 4 or 8 samples each way becomes one surfel that much larger, with the block's mean colour, and the others only confirm. A block qualifies when its corners and centre lie on one smooth surface facing the capture; samples off that surface (a groove, a wire, an edge) are kept for themselves. `match=0` in the URL turns this off.
- **Settle.** Free-list and draw-count bookkeeping.
- **Carve.** Every surfel that projects into the capture where it shows background is removed. One clearly in front of the observed surface, or one whose centre lies on a smooth observed surface while its normal is more than 45° off that surface's, loses confidence and is removed when it runs out. The second kind sticks out through the surface; association never matches it, because the normals disagree, and it hides behind correct surfels in the index map.

When the cloud is full, covered surfels are evicted first, then those not confirmed by the most recent captures, skipping any the display would draw on screen (inside the view frustum and facing the eye). A surfel is marked covered only once its finer replacement is inserted.

### Surfel record

24 bytes per surfel in five storage buffers: position as three 21-bit fixed-point values packed into two 32-bit words, an octahedral normal (2 × 16 bit), RGBA8 colour, radius and confidence as two 16-bit floats, and 32 bits of flags: last capture seen (16 bits), alive, covered, normal reliable, and the ellipse's major-axis angle (8 bits) and stretch (5 bits). 2 M surfels take 46 MiB.

### Unprojection

For an orthographic frame, pixel (i, j) of the cropped image lies at frame position `rect.xy + (i, j)` and on the ray

```
origin + right * x * halfW + up * y * halfH + dir * (depth / 65535) * range
```

where `x` and `y` are that position in [-1, 1], `origin = lookAt + dir * near` (the SDK's `camera.position`), `range = far - near`, and `halfW`, `halfH` are the camera's `right` and `top`. The SDK computes `near` and `far` as ±r of the bounding sphere about a look-at moved onto the plane through the sphere's centre, so capture cameras are sent with the look-at already on that plane. The HUD's `Unprojection` row checks this on every capture: the share of sampled points that land inside the scene bounds, and how much of the bounds they span.

## Controls

Drag to orbit, drag with Shift or the right button to pan, and use the wheel to dolly.

| Control                      | What it does                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **View**                     | `Colour` is the normal view. `Normals` shows estimated normals. `Detail` colours each surfel by its size against a display pixel: green matched, yellow about 3.5 times too large, red 8 times or more. `Covered` highlights coarse surfels kept behind finer ones.                                                 |
| **Captures/s**               | Most captures a second. `Paused` stops asking.                                                                                                                                                                                                                                                                      |
| **Tilt at grazing surfaces** | On (default): the planner may send tilted captures (see step 4). Off: focus captures only look along the user's line of sight.                                                                                                                                                                                      |
| **Server lighting**          | Off (default): captures are unlit (the `no_default_lights` stream attribute) and the client shades them with its own normals and a headlight; there is no specular. On: captures carry the server's lighting, baked from each capture's direction. Changing it empties the cloud.                                   |
| **Motion**                   | `Pointer` leaves the camera to you. The other entries move it at a fixed speed for repeatable runs.                                                                                                                                                                                                                 |
| **Fit**                      | Frames the whole scene from the current direction.                                                                                                                                                                                                                                                                  |
| **Flush**                    | Empties the cloud and starts again with a view capture and the overview captures.                                                                                                                                                                                                                                   |
| **Inset**                    | `Last capture` shows the latest capture. `Server view at rest` asks the server for a normal perspective frame of your camera whenever the planner has converged and the camera is still, and shows it instead, for comparison. The viewer is square, so the reference is framed by the vertical field of view only. |
| **Capture**                  | Size of the (square) viewer and so of every capture. Reloads the page.                                                                                                                                                                                                                                              |
| **Surfels**                  | Cloud capacity. Reloads the page.                                                                                                                                                                                                                                                                                   |

URL parameters: `capture`, `capacity` (as above), `rate`, `match=0` (keep every capture sample, however fine against the view), `lit=1` (server lighting), `final=1` (fuse the final, temporally refined frame of each capture instead of the first, at the cost of latency), `texel=0.5` (treat depth samples as texel centres instead of corners).

## Readout

| Row              | Meaning                                                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Display**      | Frames drawn per second, the drawing resolution and GPU time per frame. A frame is skipped while the previous one is still on the GPU. |
| **Surfels**      | Live surfels against capacity, and the memory they use.                                                                                |
| **Covered**      | Coarse surfels kept behind finer ones.                                                                                                 |
| **In view**      | Uncovered surfels inside the view and facing the eye (hidden ones included), and how many are under half a display pixel in size.      |
| **Slots**        | Highest slot used, free slots, and samples dropped because the cloud was full.                                                         |
| **Fusion**       | Surfels inserted, confirmed and carved in the last half second.                                                                        |
| **Captures**     | Captures received, failed and sent, and the rate over the last 5 s.                                                                    |
| **Bandwidth**    | Capture bytes (JPEG colour plus PNG depth) over the last 5 s.                                                                          |
| **Latency**      | Time from sending a capture camera to having its frame decoded.                                                                        |
| **Cycle**        | Time from one capture to the next over the last 5 s, and how much of it the scoring render and readback take.                          |
| **Other frames** | Temporal refinement frames that follow each capture, and frames nobody asked for.                                                      |
| **Unprojection** | See [Unprojection](#unprojection).                                                                                                     |
| **Planner**      | What the planner did last and why.                                                                                                     |
| **Need**         | Holes and coarse pixels in the latest scoring render, and how many holes were dropped as gaps that captures saw clear through.         |
| **Flushes**      | How often the cloud was emptied, and when and why it last was.                                                                         |

`scale` sets the drawing resolution against the window (default 1 with a GPU, 0.5 without).

`window.poc` exposes the state, capture records (`poc.records`), the per-frame log (`poc.frameLog`), failed captures (`poc.state.failures`), flushes with their reasons (`poc.state.flushLog`), `poc.flush()`, `poc.setMotion()`, `poc.setMode()`, `poc.setCamera()`, `poc.setBackground([r, g, b])` and `poc.bench(frames)` for scripted runs. To share a view, run `copy(poc.state.lastCapture.camera)` in devtools: it copies JSON holding the view the last capture was planned from (`view`) and that capture's orthographic frame (`capture`), and `poc.setCamera(<pasted JSON>)` restores the view. A bright background such as `[1, 0, 1]` makes holes obvious. `poc.state.cloud.tuning` changes how the display (not the planner's scoring) draws surfels, for diagnosing coverage: `radiusScale`, `billboard` (camera-facing discs instead of oriented ellipses), `cull` (back-face cosine, default -0.35) and `minPixels` (smallest radius in display pixels).

## Measured so far

On the public example scene (platprod), in headless Chrome 157 on SwiftShader WebGPU with no GPU, 768² captures and a 400 k cloud:

- **Unprojection:** 100% of sampled points inside the bounds on every capture, spanning 0.65 to 0.99 of each axis, so the ray formula above holds.
- **Captures:** about 210 ms from sending a camera to a decoded capture. 60 to 200 KiB per capture. Depth comes only with the first frame of each capture; the two refinement frames that follow carry none, and the first frame is marked partial.
- **Start-up:** six overviews and about 18 focus captures reach `converged` with about 270 k surfels and 2.5% of the view still flagged, which is mostly empty space through the frame. The cloud briefly reaches its 400 k capacity and evicts covered surfels on the way.
- **Orbit at 45°/s:** 1.4 captures a second (on SwiftShader the scoring readback waits behind 200 ms display frames). The predicted view's need stays between 1.6% and 4.8%, and the cloud filled to its 400 k capacity and evicted.
- **Tilted captures** fired on none of five orbit views at the default distance or three 2.5× close-ups, so on the example scene they change nothing. At convergence, 37 to 89% (median 75%) of the leftover hole pixels with a normal lie next to surfaces facing the view, mostly gaps through the space frame, and no window's need had a consistent grazing normal; the large panels face an axis and are covered by the overviews. In the close-ups the planner was still finding untried straight captures after 60 s. The tilt itself was checked with synthetic normals: a window at 85° turns 45° and its facing rises from 0.09 to 0.77.
- **Streaks on flat surfaces** (fixed): seen from below, the car's floor showed short dashes. In the `Normals` view each dash had a normal unlike the floor's: they were stray ellipses lying across the floor and poking through it, not holes. Carving surfels whose normal disagrees with the observed surface removed them. From the same underside view, 1024² captures and a 2 M cloud, isolated speck pixels on the floor fell from 190 to 67, the rest being the crease line and a fitting. The five orbit views' leftover holes did not change.
- **Display:** about 150 to 230 ms per frame at 700 × 365 for 300 k surfels. This is CPU rasterisation, so it says nothing about a GPU. Drawing one non-instanced triangle list instead of one instance per surfel cut it from 3.8 s.

- **Screen-door surfaces** (fixed): surfaces seen at an angle in a capture had regular gaps, because discs were sized for at most 2.5 times the capture pixel while samples on a slope are spaced pitch / facing apart, and because neighbours on slopes steeper than facing 0.24 were taken for depth edges (no normal, small camera-facing disc). Noisy per-capture normals also speckled the headlight shading. With elliptical surfels, the slope-aware continuity test and averaged normals, at 1400 × 730 with a 2 M cloud: the default view's need fell from 33.8% to 9.5% and a 4× close-up's from 27.6% (planner stuck) to 1.1%, with no coarse pixels left; the rear wing's slits and the tyres' speckle are gone.
- **Surfaces thinning while converging** (fixed): once the cloud was full, eviction tightened every 500 ms to "not confirmed in the last 8 captures". A focus capture confirms only its own window, so that removed most of what was on screen at once, and the planner, having already tried those regions, did not recapture them. After a flush with a 500 k cloud, live surfels fell from 496 k to 255 k and it converged with 306 k. With on-screen surfels protected it converges with 498 k and no drop. In a wheel close-up with a full 1 M cloud, isolated hole pixels on a magenta background fell from 502 to 233 (143 with a 4 M cloud that never fills), and convergence took 58 captures in 36 s instead of about 64 in 44 s.

- **Stubborn wrong pixels and slow convergence** (fixed). Position quantisation was ruled out: a 21-bit cell is about 0.002 units on the example scene, against a capture pixel of 1.4 to 3.6. Four causes, measured at 1400 × 730 with 1024² captures and a 4 M cloud that never fills:
  - _Superseded surfels drawn in front._ A covered surfel was pushed back by its radius. A disc is a tangent plane, so on a convex surface seen at a shallow angle it lies in front of the finer surfels that replaced it, and it was drawn, and scored, instead of them. In a wheel close-up the `Covered` view showed covered surfels over most of the tyre's tread; neither a capture twice as fine nor one tilted 35° changed the need there (84 coarse pixels before and after). Pushed back by twice the ellipse's length, the same flush ends at 0.9% need instead of stalling at 7.8%, and pinholes to the background fall from 0.58% to 0.39% of the model's pixels.
  - _Fusion was not idempotent._ The index map drew each surfel as a screen-aligned square at one depth and kept the nearest, so nearer parts hid the surfels of the surface behind them and those samples were inserted again by every capture: repeating one identical capture inserted 58.6 k of its 207 k samples (28%) each time, without closing a hole. With the index map described above, three repeats insert 2,626, 588 and 338 of 215 k samples (1.2% falling to 0.2%), and the converged cloud for the same view is 0.41 M surfels instead of 1.19 M.
  - _Edge colours were frozen._ A surfel first seen next to a depth step kept that blended colour, because colour was only replaced while confidence was low and every confirmation raised confidence. A colour quality rule now lets a cleaner sample replace it. With all four fixes, bright specks (pixels over 45 levels brighter than the 7 × 7 median) fell from 3.1% to 2.8% of the model's pixels at the default distance and dark ones from 1.7% to 1.5%; the server's own frame of that view scores 1.8% and 0.8% on the same measure, which is real detail.
  - _The planner chased what no capture can fill._ Gaps between parts counted as holes, and lone coarse pixels kept it busy. With gaps and lone pixels dropped, the view capture first and the stall rule, a flush at the default distance converges after 10 captures (one view, six overviews, three focus) instead of 46 to 51, in 5.5 s instead of 31 to 36 s on SwiftShader. A flush in the wheel close-up takes 13 captures, and arriving there from the default view 9. After a 50° orbit in the close-up the view reaches the same quality without a flush as with one (pinholes 0.22% against 0.17%, bright specks 1.6% against 1.7%), so nothing wrong survives a camera move. On SwiftShader the close-ups still take 18 to 45 s, because scoring a 2 to 4 M surfel cloud takes 1 to 2 s per capture there; the `Cycle` row shows the split on a real GPU.
- **Surfels matched to the view.** Before, every capture sample became a surfel, however fine against the display, so a deep close-up view filled the cloud with surfels the view could not show. With surfels capped at the view's resolution (see Associate), at 1400 × 730 with 1024² captures and a 4 M cloud, off against on (two runs each unless noted):
  - Flush at the default distance: 418 k against 411 k surfels, 10 captures either way. Captures there already match the view.
  - Wheel close-up, arriving from the default view (one run): 2.76 M against 1.75 M surfels, of which 1.27 M against 145 k in view are under half a display pixel. It took 12 against 8 captures, ending at 1.0% against 1.3% need, so the capture count is not a like-for-like saving.
  - Flush in the close-up: 2.18 M against 1.64 M, and 2.26 M against 2.17 M in the second run; under half a pixel, 758 k against 201 k and 774 k against 400 k. Runs differ by which windows the planner picks.
  - Two orbits in the close-up (50°, then 90° back) without a flush: off, the cloud reaches its 4 M capacity at the first orbit and the second view (one run) stalls at 4.5% need; on, it holds 3.25 to 3.58 M after the first and 3.90 M after the second, which converges at 0.8%.
  - Pinholes (0.27 to 0.38% against 0.29 to 0.38%) and specks did not change beyond run-to-run differences.
- **Start-up flushes.** On the example scene the first frame reports one visible item, the next few report 2,451, and later frames report one again, with bounds that differ by 0.0001. Each flip looks like a scene change and empties the cloud, which at start-up holds little. The capture that reveals a change is now fused into the emptied cloud instead of being asked for again.

Not measured yet: frame time, capture rate and fusion cost on real GPUs; image quality against the server's perspective frame (there is only the visual inset, no pixel metric); interiors; scene changes beyond the flush-on-change rule.

## Known gaps

- **Scene changes** follow the rule _drag means static, still means it may change_: a frame nobody asked for that arrives at rest with different scene content (bounds, cross-section, scene view summary or model view) empties the cloud. There is no partial invalidation yet.
- **Interiors** are not handled. Orthographic captures see the outside of the bounding sphere.
- **Specular** highlights are lost with unlit captures, by design.
- **Ground surface in orthographic frames.** On the example scene, orthographic captures contain a light grey surface below the car, with depth, that the perspective frame does not show. It becomes surfels.
- **16-bit depth** gives a step of 2r / 65535 at every zoom. Close-up captures would need 24- or 32-bit depth.
- **Exposure:** captures can be taken from any direction around the exterior. The design's mitigation, a cone around the user's real camera, is not implemented; focus captures stay on the user's line of sight and tilted ones within 45° of it, but overviews do not.
- **Translucent surfaces.** The example car's radiator sits behind a translucent cover. The capture's depth is the radiator's and its colour is the blend, so the cloud shows the fins and looks speckled where the server shows a smooth tinted panel.
- **Capacity in close-ups.** Each focus capture is orthographic at one pixel size, so in a deep perspective view it oversamples the far part of its window. Surfels are capped at the view's resolution only on smooth surfaces and in steps of two, so a wheel close-up of the example scene still takes 1.6 to 2.2 M surfels, and each new close-up view adds to that: a 4 M cloud is nearly full after two orbits.
- **Detail finer than the view is kept.** Nothing replaces surfels already in the cloud with coarser ones. Back at the default distance after the close-ups above, 3.0 M of the 3.2 M surfels in view are under half a display pixel, and bright and dark specks are 3.6% and 2.4% of the model's pixels against 2.8% and 1.5% for a fresh cloud at that view.
- **Scoring resolution.** The planner scores at 128 pixels wide and so cannot see gaps narrower than a few display pixels.
- **Silhouettes of curved surfaces.** Where a surface turns away from the view (the top edge of a tyre), samples below facing 0.15 are not inserted, so a band a few pixels wide keeps coarse overview surfels with ragged edges. Tilted captures reach it only when the window's need agrees on one normal.
- The quantisation box comes from the visible bounds at start-up. If the scene grows past it, the cloud is emptied.
