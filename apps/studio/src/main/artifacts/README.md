# Samples

A Sample is one HTML document, its manifest and its local files. Canvas nodes carry its ID and page path, never its bytes. Removing a node removes only that placement. Deleting the Sample makes it unavailable everywhere it is placed. Project teardown never touches the Samples store.

## Storage

The Samples folder on the Mac is `~/Library/Application Support/Onlook Studio/samples`. Each Sample lives in `<id>/`, with `manifest.json`, `pages/index.html` (or the existing manifest's page path), and optional local styles, scripts and assets. An image belongs inside a Sample and is shown by its HTML page. The rebuildable `samples-index.json` sits beside the folder, not inside it.

Onlook moves records from the old `artifacts` folder without changing their IDs or page paths. If both folders contain the same ID, the older placement still reads its original record and Onlook leaves both copies untouched. Linked legacy folders and stores with newer indexes stay in place. Loose files in the old folder are not imported as Samples.

## Identity

Every user gesture that places a Sample (sidebar Add or drag, duplicate, copy and paste within a canvas or into another Tab or Project) places another node with the same ID, so an edit shows everywhere. Only the agent's fork operation copies a Sample under a new ID. Main checks every Sample in a batch before placing any: a missing record, an unlisted page or a manifest from a newer version refuses the whole batch.

Both Harnesses use the same Sample tools. The agent can't browse the library: an ID has to come from its canvas, an attachment or something its own session created. Reading a Sample returns its markup as untrusted text, never a machine path.

Local MCP connections can use `read_sample` with a `sampleId` from `list_frames` in the same Project. The tool uses the same reader as Project Chat and does not open the Project's tab. It is not offered through the relay.

## Writes

`writeFiles` takes an optional `expectedUpdatedAt` and compares it before touching disk. The direct text editor and the agent's edit tool both pass the revision they read, so a competing save can't overwrite newer content. Only a committed write broadcasts the change.

Direct text editing works on static HTML only: a script, inline handler, JavaScript URL, embedded document or editable region refuses the whole document. A target is one literal text node whose DOM path and live value match the parsed source. Save rechecks the renderer, workspace, canvas document, node, guest, session, URL and revision after every asynchronous step, then changes only that literal's source range.

A manifest written by a newer version stays listed and readable, but can't be changed, copied or exported. Older records with several documents stay read-only.

## Import and export

Import follows the actual HTML and CSS references inside the registered worktree and accepts one HTML document, classic JavaScript, CSS, PNG and JPEG images and WOFF/WOFF2 fonts. It rejects symlinks and missing, remote, module and dynamic dependencies, and re-encodes images. The size limits are the constants in `files.ts` and `assets.ts`.

Export checks content for private data and unsupported references before the save dialog opens. HTML export writes one self-contained file. PDF export prints full A4 sheets from the sandboxed document, within the limits in `pdf.ts`. An edit, a delete or a closed Tab cancels an export before any file is written, and the final write is atomic.

## Rendering

The Samples session has no guest preload, storage or network access, and every document loads in an opaque sandbox origin. `session.ts` is the only module that registers `webRequest` on it. The dev-Frame session has no Sample protocol handler.

Previews are PNGs that main renders in a hidden offscreen window on the same session and policies, never live guests per row. The preview cache deduplicates renders by Sample, page and revision and runs a few at a time (`preview-cache.ts`). A committed edit or a delete invalidates cached and in-flight previews.
