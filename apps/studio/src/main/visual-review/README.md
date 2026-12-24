# Visual Review

A Frame's appearance kept as evidence, and a later capture compared with it. The entry is the Frame's context menu; the surface is a dialog in `renderer/src/canvas/visual-review/`.

## Capture

`capture.ts` reads what the page reports about itself, then captures through `captureAgentFrame` (`canvas/agent.ts`), the same path `capture_frame` uses. It therefore inherits the live-guest identity checks, whole-image judging, viewport re-checks, navigation detection and cancellation. It asks for a live page only: a fresh off-screen load would be a different state than the one the person is reviewing.

The one script it runs waits, bounded, for `document.fonts.ready` and two paints. It changes nothing in the page. Facts recorded with every capture: URL, title, CSS viewport, device pixel ratio, scroll, font status, running animation count, the PNG's own size, the time, and whether the page was captured live or freshly.

A difference is an observation. It is not a defect: the panel reports changed pixels, percentages, changed-region boxes, antialiased pixels set aside, and the conditions that make a comparison less trustworthy (animations, fonts still loading, scroll differing, a resize during capture, a fresh-load baseline). Two captures are refused as incomparable when their image sizes, URLs or viewports differ; nothing is ever resized to force a match.

## Evidence

`store.ts` keeps it under `stateRoot()/visual-review/<workspace hash>/`, beside the image blobs:

```
manifest.json
<frame hash>/baseline-<id>.png
<frame hash>/current-<id>.png
<frame hash>/diff-<id>.png
```

Frame ids are hashed, so no user-controlled text reaches a path. The manifest is versioned, read with a size cap, structurally validated entry by entry, and written atomically. A manifest that cannot be read is reported and left untouched. One baseline per Frame, replaceable, and one comparison; replacing or deleting a baseline removes the pictures it owned. Deleting a Project clears the whole directory (`workspace/project-state.ts`).

Nothing leaves the machine: no upload, no telemetry with pixels or page content, and no MCP tool exposes the evidence.

## Comparison

`compare.ts` is pure: `pngjs` decodes, `pixelmatch` (OKLab HyAB distance, antialiasing detection) finds differences, and a separable dilation plus flood fill groups them into boxes that count only real changed pixels. It runs in `compare-worker.ts`, a worker thread, so a multi-megapixel diff never stalls main.

Bounds are enforced before decoding (`png.ts`): at most 8192 on an edge, 24 megapixels, and 16 MiB per stored picture.

## Qualification

Unit tests sit beside each module. The application-level proof runs a real Frame in the app against a served fixture, changes the fixture, and reads the stored evidence back.
