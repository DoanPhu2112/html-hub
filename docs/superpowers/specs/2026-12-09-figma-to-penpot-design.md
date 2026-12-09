# Design Spec: Figma (`.fig`) → Penpot 2.19.5 Import & Conversion

- **Date:** 2026-12-09
- **Branch:** `AI-Integration`
- **Target Runtime:** Bun 1.3+ / `oven/bun:1.4-alpine` (Docker) + Penpot `2.19.5`
- **Reference Real Fixture:** `LBP Design - Loyalty Banking Platform.fig` (2.6 MB ZIP, `fig-kiwi` v110, Chunk 0 `deflate-raw` 31 KB → 78 KB, Chunk 1 `zstd` 2.6 MB → 17.4 MB)

---

## 1. Objective & Scope

Allow HTML Hub users to upload exported Figma files (`.fig`) — and native Penpot files (`.penpot`) — directly into HTML Hub, convert them server-side into editable Penpot `2.19.5` designs, open them immediately in `/design/<id>`, and continue editing both manually in Penpot and via HTML Hub's AI Chat / 65 Remote MCP tools.

### In Scope (Fidelity Level 2 — Full UI/UX + Design System)
1. **Binary `.fig` ingestion & dynamic Kiwi decoding** (`fig-kiwi` ZIP archive or raw `fig-kiwi` stream, supporting both `deflate-raw` and `zstd` via `Bun.zstdDecompressSync`, decoding directly from the embedded Chunk 0 binary schema so newer Figma schema revisions work without hardcoded tables).
2. **Direct `.penpot` upload passthrough** (validate ZIP + `manifest.json` and import via `penpot.importFile()`).
3. **Full Level 2 Figma → Penpot `2.19.5` v3 mapping:**
   - Multi-page hierarchy (`DOCUMENT`, `CANVAS`, `SECTION`, `FRAME`, `GROUP`, mask groups).
   - Coordinate & nested 2×3 affine transform normalization to Penpot `selrect`, `points`, `transform`, `transformInverse`, `rotation`, `flipX`/`flipY`.
   - Geometry: `RECTANGLE`/`ROUNDED_RECTANGLE` (4 independent corner radii `r1..r4`), `ELLIPSE` (including `arcData` → `path`), `LINE`, `STAR`, `REGULAR_POLYGON`, `VECTOR` (`fillGeometry`/`strokeGeometry` + `vectorNetworkBlob` decoding to Penpot `fdata/path-data`).
   - `BOOLEAN_OPERATION` (`UNION`, `SUBTRACT`, `INTERSECT`, `EXCLUDE`) → native Penpot `bool` with precomputed path content.
   - Auto Layout (`HORIZONTAL`/`VERTICAL`/`WRAP`, gap, padding, alignment, sizing `fill`/`auto`/`fix`, absolute positioning, min/max W/H) and layout constraints (`constraintsH`/`constraintsV`).
   - Rich Text (`textData`, `characterStyleIDs`, `styleOverrideTable`) → Penpot paragraph/span tree + missing font detection.
   - Multi-fills (`SOLID`, `GRADIENT_LINEAR`, `GRADIENT_RADIAL`, `IMAGE` embedded from `images/<sha1>`), multi-strokes (`strokeAlign`, individual weights, dash pattern, caps/joins), effects (`DROP_SHADOW`, `INNER_SHADOW`, `LAYER_BLUR`).
   - Native `components/v2` (`SYMBOL`), `variants/v1` (`COMPONENT_SET`), `INSTANCE` with text/fill/visibility/size overrides, and safe fallback detaching for external library instances using `derivedSymbolData`.
   - Figma `VARIABLE_COLLECTION` + `VARIABLE` (`COLOR`, `FLOAT`, `STRING`, aliases, modes) → Penpot `tokens.json` (`design-tokens/v1` W3C DTCG) + Paint/Text Styles → Library `colors/` & `typographies/`.
   - `prototypeInteractions` (`ON_CLICK`, `ON_HOVER`, `AFTER_TIMEOUT` → `NAVIGATE`, `OPEN_OVERLAY`, `SWAP_OVERLAY`, `BACK`, `CLOSE`, `URL`) → Penpot `interactions`.
4. **UX & Storage (Option A):**
   - Entry points in both the shared **Upload** modal (`.fig`, `.penpot`) and **Import Figma (.fig)** inside the `＋ New` menu.
   - Automatic redirect to `/design/<id>?imported=1` displaying a collapsible **Figma Import Report** banner/drawer (counts, categorized warnings, missing fonts, and a button to download the original `source.fig`).
   - File size limit: `MAX_UPLOAD_BYTES` (`100 MB`).
5. **Security & Reliability:** zip-bomb protection, path traversal blocking, magic-byte validation, SVG sanitization via `src/mcp/assets.js`, and atomic rollback on failure.

### Out of Scope
- Live Figma REST API syncing (users upload local `.fig` exports).
- Server-side font file extraction/licensing (missing fonts are reported clearly so users can upload them into Penpot or accept the fallback font).
- FigJam-specific widgets (`STICKY`, `CONNECTOR`, `SHAPE_WITH_TEXT`, `WIDGET`) beyond basic text/shape fallback with conversion warnings.

---

## 2. Module Architecture (`src/figma/`)

All conversion logic lives in isolated, independently testable modules under `src/figma/`, with zero external binaries or Docker sidecars:

```text
src/figma/
├── zip.js          # Safe ZIP reader & writer (stored + deflate, zip-bomb & traversal guards)
├── kiwi.js         # Dynamic binary Kiwi schema parser + document decoder (deflate-raw & Bun.zstdDecompressSync)
├── blobs.js        # Binary blob decoders: vectorNetworkBlob, commandsBlob (fillGeometry/strokeGeometry)
├── normalize.js    # Builds ordered Figma document tree, resolves images, overrides, styles, variables, interactions
├── penpot-math.js  # 2D affine matrix math -> Penpot selrect, points, transform, transformInverse, rotation, flip
├── to-penpot.js    # Maps normalized Figma document -> Penpot 2.19.5 v3 file tree + ConversionReport
└── index.js        # Public facade: detectDesignUpload(), convertFigToPenpot(), validatePenpotArchive()
```

### Module Contracts
1. **`src/figma/zip.js`**
   - `readZipEntries(bytes, { maxEntries = 10_000, maxTotalBytes = 250 * 1024 * 1024 })` → `Map<string, Uint8Array>`
   - Rejects entries with absolute paths, `..` segments, NUL bytes, duplicate traversal tricks, or decompressed totals exceeding `maxTotalBytes`.
   - `writeZipEntries(entries: Array<{ name: string, data: Uint8Array, compress?: boolean }>)` → `Uint8Array` (standard ZIP v2.0 with CRC32 + deflate for JSON and store for already-compressed PNG/JPEG/WebP).
2. **`src/figma/kiwi.js`**
   - `parseFigKiwi(bytes)` → `{ version: number, schema: KiwiSchema, message: object }`
   - Validates 8-byte magic `"fig-kiwi"` (or `"fig-jam."`), reads uint32 LE version, decompresses Chunk 0 (`deflate-raw`) to decode the binary Kiwi schema definition table (`ENUM`, `STRUCT`, `MESSAGE`), decompresses Chunk 1 (`zstd` when magic is `28 b5 2f fd` via `Bun.zstdDecompressSync`, else `deflate-raw` via `node:zlib` `inflateRawSync`), and decodes the root `Message` dynamically against the parsed schema.
   - Supports arbitrary unknown fields/types safely so future Figma schema additions never crash the parser.
3. **`src/figma/blobs.js`**
   - `decodeCommandsBlob(blobBytes)` → `Array<PathCommand>` (`M`, `L`, `Q`, `C`, `Z` from Figma's float32 binary command stream).
   - `decodeVectorNetworkBlob(blobBytes)` → `{ vertices, segments, regions }` → converts closed/open subpaths into Penpot `fdata/path-data` segments when `fillGeometry`/`strokeGeometry` is absent.
4. **`src/figma/normalize.js`**
   - Reconstructs parent-child tree from `message.nodeChanges` keyed by `guid` (`"sessionID:localID"`), sorted by Figma's lexicographical `parentIndex.position`.
   - Indexes `blobs` by index, `images/<sha1>` entries by hex hash (also inspecting `imageHash` byte arrays), `variableCollections`, `variables`, `styles`, `symbols` (`SYMBOL`), and `componentSets` (`COMPONENT_SET`).
   - Resolves `INSTANCE` overrides (`symbolData.symbolOverrides` and `derivedSymbolData`) against the referenced `SYMBOL` subtree; marks missing/external `symbolID` instances as `externalSymbol: true` so the mapper detaches them cleanly without losing rendered geometry.
5. **`src/figma/penpot-math.js`**
   - Composes Figma's local `transform` (`m00, m01, m02, m10, m11, m12`) down the ancestor chain to compute world-space 2×3 transform matrix, bounding box (`x, y, width, height`), Penpot `selrect` (`{ x, y, width, height, x1, y1, x2, y2 }`), 4 transformed corner `points`, `rotation` (degrees `0..360`), `flipX`/`flipY`, `transform` (`{ a, b, c, d, e, f }`), and `transformInverse`.
6. **`src/figma/to-penpot.js`**
   - Generates deterministic UUIDv4 IDs for Penpot file, pages, shapes, components, colors, typographies, media objects, and storage objects.
   - Emits exact Penpot `2.19.5` v3 archive entries:
     - `manifest.json` (`type: "penpot/export-files"`, `version: 1`, `generatedBy: "html-hub-figma-importer/1.0"`, `features: ["fdata/path-data", "design-tokens/v1", "variants/v1", "layout/grid", "components/v2", "fdata/shape-data-type"]`)
     - `files/{fileId}.json` (including `migrations` list matching Penpot `2.19.5` export baseline so `import-binfile` accepts it cleanly without re-running destructive legacy migrations)
     - `files/{fileId}/pages/{pageId}.json` + `files/{fileId}/pages/{pageId}/{shapeId}.json` (including Root Frame `00000000-0000-0000-0000-000000000000` with `shapes: [...topLevelIds]`)
     - `files/{fileId}/components/{compId}.json` (for `components/v2` & `variants/v1`)
     - `files/{fileId}/colors/{colorId}.json`, `files/{fileId}/typographies/{typoId}.json`, `files/{fileId}/media/{mediaId}.json`
     - `files/{fileId}/tokens.json` (W3C DTCG sets per Variable Collection/Mode)
     - `objects/{objId}.json` + `objects/{objId}.{ext}` (validated PNG/JPEG/WebP/GIF or sanitized SVG)
   - Builds `ConversionReport`:
     ```json
     {
       "source": "figma",
       "sourceFileName": "LBP Design — Loyalty Banking Platform",
       "figmaSchemaVersion": 110,
       "convertedAt": "2026-12-09T10:00:00.000Z",
       "durationMs": 420,
       "stats": {
         "pages": 4,
         "frames": 42,
         "shapes": 1820,
         "vectors": 310,
         "booleans": 12,
         "texts": 540,
         "images": 18,
         "components": 35,
         "variants": 6,
         "instances": 210,
         "tokens": 64,
         "tokenSets": 2,
         "interactions": 14
       },
       "missingFonts": ["SF Pro Display"],
       "warnings": [
         { "code": "EXTERNAL_COMPONENT_DETACHED", "count": 5, "sampleNodes": ["Icon / Arrow"], "message": "..." }
       ]
     }
     ```
7. **`src/figma/index.js`**
   - `convertFigToPenpot(figBytes, { fileName? })` → `{ penpotBytes, report, meta }`
   - `validatePenpotArchive(bytes)` → `{ fileName, pageCount, report }`

---

## 3. Data Flow, Storage & API Changes

### 3.1. SQLite Schema Migration (`src/server.js`, idempotent on startup)
Add 2 columns to `slides` via `ALTER TABLE` if absent:
- `import_source TEXT` (`'figma'` | `'penpot'` | `NULL`)
- `import_report TEXT` (JSON string of `ConversionReport`, capped at 512 KB)

### 3.2. File Storage Layout (`uploads/<categoryId>/<slideId>/`)
- `v1.penpot` — the converted (or directly uploaded) Penpot archive; exported back from Penpot after `importFile()` so `penpot_revn` and `v1.penpot` are guaranteed canonical.
- `source.fig` — optional original `.fig` binary preserved alongside `v1.penpot` when `import_source === 'figma'`. Never participates in the `slide_versions` table so `saveVersion` and `restoreVersion` remain unchanged.

### 3.3. Design Service Extension (`src/designs.js` & `src/penpot-client.js`)
- Extend `penpot.importFile(projectId, name, bytes, { timeoutMs? })` in `src/penpot-client.js` to accept an optional per-call `timeoutMs` (defaulting to `Math.max(PENPOT_TIMEOUT_MS, 90_000)` for imports so large converted archives do not hit the 30s default timeout).
- Add `designs.importDesign({ title, categoryId, categoryName, owner, author, tags, penpotBytes, sourceFigBytes, importSource, importReport })`:
  1. Resolve/create `projectId` via `projectFor(categoryId, categoryName)`.
  2. Call `penpot.importFile(projectId, title, penpotBytes, { timeoutMs: Math.max(timeoutMs, 90_000) })`.
  3. Fetch `revn = await penpot.getRevision(imported.id)` and `canonicalBytes = await penpot.exportFile(imported.id)` (ensures v1 matches Penpot's exact persisted state; falls back to `penpotBytes` only if needed — on failure, archive the imported Penpot file).
  4. Write `v1.penpot` (and `source.fig` if provided) under `uploads/<categoryId>/<slideId>/`.
  5. Insert `slides` (with `import_source`, `import_report`), `slide_versions` (`v1`, description `'Imported from Figma'` or `'Imported from Penpot'`), and `upload_events` (`'imported'`).
  6. On any disk or DB error: remove directory and call `archivePenpotFile(imported.id)`.

### 3.4. HTTP Endpoints (`src/server.js`)
- **`POST /api/designs/import`**:
  - Authenticated multipart/form-data (`file`, `title`, `categoryId`, `ownerName`, `tags`), enforcing `MAX_UPLOAD_BYTES` (`100 MB`).
  - Rejects with `400` if designs are disabled, file extension/magic bytes are invalid, or conversion fails with a structured message.
  - Converts `.fig` → `.penpot` (or validates `.penpot`), calls `designs.importDesign(...)`, returns `201 { slide, report }`.
- **`POST /api/slides`**:
  - When `designsEnabled` and the uploaded file ends in `.fig` or `.penpot`, delegates directly to the same import handler so the existing Upload modal works seamlessly.
- **`GET /api/designs/:id/import-report`**:
  - Authenticated; returns `{ importSource, report, hasSourceFig }` (or `404` if design does not exist).
- **`GET /api/designs/:id/source.fig`**:
  - Authenticated; streams `uploads/<categoryId>/<slideId>/source.fig` with `Content-Disposition: attachment; filename="<sanitized-title>.fig"` and `Content-Type: application/octet-stream` (or `404` if absent).
- **MCP context awareness (`src/mcp/tools.js`):**
  - Include `importSource` in `list_designs` items when present so AI agents know when a design originated from Figma.

---

## 4. UI / UX Design

### 4.1. Hub Home (`public/index.html`)
- Add `<button class="menu-item" id="importFigmaButton" hidden>Import Figma (.fig)</button>` in `#newMenu` right next to `New design` (shown whenever `designsEnabled`).
- Update `#uploadForm` file input `accept` to include `.fig,.penpot` (when `designsEnabled`) and update helper text.
- Clicking **Import Figma (.fig)** opens `#uploadDialog` pre-labeled `"Import Figma / Penpot design"` with the file picker filtered to `.fig,.penpot`.
- Selecting a `.fig` or `.penpot` file displays an inline conversion notice (*"Figma file detected — will be converted to an editable Penpot design"*), shows upload progress, then transitions the status text to `"Converting Figma → Penpot..."` while awaiting the server response.
- On `201`, redirect straight to `/design/${encodeURIComponent(slide.id)}?imported=1`.

### 4.2. Design Page (`src/design/design-page.jsx`)
- On load, if the design has `importSource === "figma"` (or `?imported=1`), fetch `GET /api/designs/:id/import-report`.
- Show a dismissible **Figma Import Report** panel/drawer (auto-opened once when `?imported=1`, re-openable via a compact `"Import report"` button in the topbar):
  - Summary pills: pages, frames, shapes, images, components/variants, tokens, interactions.
  - Missing fonts list (if non-empty) with guidance to install/upload those fonts in Penpot if exact typography is required.
  - Grouped warnings table (`code`, `count`, `message`, sample layer names).
  - Action button: **Download original `.fig`** (`GET /api/designs/:id/source.fig`).

---

## 5. Error Handling & Security

| Threat / Failure | Mitigation |
|---|---|
| Zip bomb / decompression DoS | Stream/bounded inflate with hard caps: `maxEntries = 10,000`, `maxTotalBytes = 250 MB`, max single entry `150 MB`. Reject with `400` before allocating excessive memory. |
| Path traversal in ZIP | Reject any entry starting with `/`, `\`, drive letter, NUL byte, or containing `..` path segment. |
| Spoofed `.fig` / `.penpot` | Verify ZIP magic + `canvas.fig` `"fig-kiwi"` header (or raw `"fig-kiwi"` header) for `.fig`; verify `manifest.json` with `type === "penpot/export-files"` for `.penpot`. |
| Malicious SVG inside `.fig` images | Run every embedded SVG through `sanitizeSvg()` from `src/mcp/assets.js`; validate raster magic bytes (`PNG`, `JPEG`, `WebP`, `GIF`) and reject unknown image binaries with a warning instead of crashing. |
| Penpot rejects converted archive or times out | Surface clear `422`/`502` error without leaving orphan folders or unarchived Penpot files; keep rollback atomic in `designs.importDesign()`. |
| Huge / deeply nested Figma trees | Iterative or depth-capped (`maxDepth = 128`) traversal + node count cap (`100,000` nodes) to prevent stack overflow. |

---

## 6. Verification & Testing Plan

1. **Unit tests (`tests/figma-kiwi.test.js`):**
   - Dynamic Kiwi binary schema parsing & message decoding (both `deflate-raw` and `zstd` chunks).
   - `decodeCommandsBlob` and `decodeVectorNetworkBlob` (M/L/Q/C/Z, multiple regions).
   - Safe ZIP reader/writer (zip-bomb cap, traversal rejection, CRC verification).
   - Real schema smoke test: parse `LBP Design - Loyalty Banking Platform.fig` when present on disk, asserting non-empty pages, frames, texts, and zero uncaught decoder exceptions.
2. **Unit tests (`tests/figma-converter.test.js`):**
   - Synthetic Figma documents covering every Level 2 feature: multi-page, nested rotated frames, Auto Layout flex/wrap/constraints, rect `r1..r4`, ellipse arc → path, vector paths, boolean operations (`UNION`/`SUBTRACT`/`INTERSECT`/`EXCLUDE`), rich text style runs + missing font detection, solid/linear/radial/image fills, multi-strokes, drop/inner shadow + blur, `SYMBOL` + `COMPONENT_SET` (variants) + `INSTANCE` overrides + external detached fallback, `VARIABLE_COLLECTION`/`VARIABLE` → `tokens.json` (modes + aliases), and prototype interactions.
   - Verify generated `.penpot` ZIP structure (`manifest.json`, `files/`, `pages/`, `components/`, `tokens.json`, `objects/`) and `ConversionReport` accuracy.
3. **API & Service Integration tests (`tests/figma-import-api.test.js`):**
   - `POST /api/designs/import` and `POST /api/slides` with `.fig` and `.penpot` files.
   - `GET /api/designs/:id/import-report` and `GET /api/designs/:id/source.fig` (including auth checks).
   - Atomic rollback when mocked `penpot.importFile()` fails.
4. **Real Penpot `2.19.5` E2E Verification (`scripts/e2e-figma-import-real-penpot.js`):**
   - Upload real `/mnt/c/Users/Admin/Downloads/LBP Design - Loyalty Banking Platform.fig` to live HTML Hub (`http://localhost:4173`) backed by real Penpot `2.19.5` Docker (`http://localhost:9001`).
   - Verify `penpot.importFile()` accepts the generated `.penpot` archive with zero backend errors.
   - Open `/design/<id>?imported=1` in real Playwright Chromium, verify the Import Report drawer renders, Penpot workspace loads all pages/boards without runtime exceptions, capture canvas screenshots for visual inspection against `thumbnail.png`, and verify MCP tools (`get_design_context`, `list_components`, `get_design_tokens`) work on the imported design.
