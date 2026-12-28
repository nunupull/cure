<div align="center">
  <img src="apps/desktop/build/icon.svg" width="72" height="72" alt="">
  <h1>Cure</h1>
  <p>A local-first knowledge and long-form writing workspace combining a 2D spatial whiteboard, real-time synced linear manuscripts, a lossless academic block editor, a native Android app &amp; offline-first mobile PWA, serverless S3 / R2 / MinIO &amp; append-only WebDAV sync, and a single-container self-hosted sync server.</p>
  <p><a href="./README.md">简体中文</a> · <a href="https://nunupull.github.io/cure/">Interactive Website &amp; Mobile Sandbox</a> · <a href="https://github.com/nunupull/cure/releases/latest">Download Windows &amp; Android Release (v0.5.0)</a> · <a href="./docs/architecture.md">Architecture</a> · <a href="./llms.txt">llms.txt</a></p>
</div>

Cure is an open-source (MIT) Electron desktop app and offline-first web/mobile companion built with TypeScript, React 19, Yjs CRDT, and Node 24's built-in `node:sqlite` (WAL mode, zero C++ native addon compilation). Whiteboard, split-view, continuous manuscript, and mind map are four live projections of the same local cards—backed by open Markdown (`.md`) and JSON Canvas 1.0 (`.canvas`) import/export.

<table>
  <tr>
    <th width="50%">Desktop Whiteboard · Card Groups, Sequence Links & Mixed Media</th>
    <th width="50%">Desktop Split View · 2D Canvas Synced Live with Continuous Manuscript</th>
  </tr>
  <tr>
    <td><a href="docs/images/desk-spatial-canvas.png"><img src="docs/images/desk-spatial-canvas.png" alt="Cure desktop infinite canvas showing chapter groups, red sequence connectors, blue reference links, and embedded files"></a></td>
    <td><a href="docs/images/split-desk-manuscript.png"><img src="docs/images/split-desk-manuscript.png" alt="Cure desktop split view with a 2D spatial canvas on the left synced live to a continuous linear manuscript on the right"></a></td>
  </tr>
</table>

<table>
  <tr>
    <th width="33%">Mobile Stream & Margin Notes</th>
    <th width="33%">Pinch-to-Spatial Overview</th>
    <th width="34%">WYSIWYG Touch Editor</th>
  </tr>
  <tr>
    <td><a href="docs/images/mobile-stream.png"><img src="docs/images/mobile-stream.png" alt="Cure mobile card stream displaying a side-edge margin-note tab and spine scale"></a></td>
    <td><a href="docs/images/mobile-spatial.png"><img src="docs/images/mobile-spatial.png" alt="Cure mobile spatial overview showing 2D groups, connectors, and long-press card stacking"></a></td>
    <td><a href="docs/images/mobile-wysiwyg.png"><img src="docs/images/mobile-wysiwyg.png" alt="Cure mobile WYSIWYG rich-text editor with keyboard-docked formatting bar and zero raw Markdown syntax required"></a></td>
  </tr>
</table>

All screenshots are captured from the running desktop and mobile apps. Try the interactive spatial-to-manuscript preview and offline mobile PWA sandbox directly at [nunupull.github.io/cure](https://nunupull.github.io/cure/).

## Why This Project Exists

Deep research, literature review, and long-form writing normally break across three disconnected stages:

1. **Linear document editors handle final drafts well but fight structural thinking.** Once you collect thirty or forty excerpts, counterarguments, and citations, a single vertical scroll makes parallel structures and causal chains hard to see—reordering sections means endless cut-and-paste.
2. **Conventional infinite whiteboards stop short of writing and break on phones.** Arranging cards spatially clarifies structure, yet turning that canvas into prose forces copying text into another editor. On a 6-inch phone screen, desktop-style pan-and-drag canvases are awkward or stripped down to a bare inbox.
3. **Visual card apps are commonly closed-source cloud subscriptions.** Research notes remain locked inside proprietary servers with limited offline reliability and no straightforward self-hosting path.

Cure keeps all primary data **local-first, plaintext-friendly, and user-owned**, projecting the exact same local cards across desktop whiteboard, split manuscript, linear document, mind map, and an offline-first mobile card folio.

### How It Compares

| Dimension | Linear / Backlink Note Apps | General Whiteboards & Mind Maps | Cloud Subscription Visual Note Apps | Cure |
| --- | --- | --- | --- | --- |
| Spatial layout to continuous manuscript | Single-column linear editing only | Good for ideation; drafting requires manual copy-out | Grouping exists, rarely paired with live manuscript projection & transition notes | Four live synchronized views (Whiteboard / Split / Manuscript / Mind Map) with lossless GFM tables, offline KaTeX math, `![[Card#Section]]` live transclusion, `@citekey` citations & auto-compiled `GB/T 7714` / `APA 7` bibliography, plus offline Word `.docx` (native `<w:tbl>` tables, footnotes & images), `.html`, and `.zip` export |
| Mobile capture & organization | Typing raw Markdown syntax on phones is slow | Dragging desktop canvases on 6-inch screens is clumsy | Often a light viewer or capture-only inbox | Signed native Android `.apk` (`4.95 MB`) & offline-first PWA (`@cure/mobile`): 1:1 lossless academic Yjs round-trip (tables/math/images/callouts/transclusions), 30-revision card history, inbound & outbound Share sheet (including styled quote cards), offline voice notes, 60fps pinch-zoom 3-page LRU offline PDF reader & annotation drawer |
| Literature reading to writing | Relies on external PDF readers and copy-paste | Static screenshots or file links only | Cloud-dependent parsing | Streaming HTTP `206 Range` PDF reader, 2-column academic PDF smart selection, `2x DPR` area figure/formula snipping with local OCR captions, `.bib`/`.ris` bibliography import, full-corpus `source_fts` across digital PDF pages & imported docs, and bidirectional flashing rect jumps |
| Data ownership & multi-device sync | Local Markdown or paid cloud | Cloud project workspaces | Closed cloud subscription | Built-in `node:sqlite` WAL + `.curebak` SHA-256 verified archive (preserving 50-revision card histories) + streaming nested Markdown folder importer; 4 sync modes: LAN QR bridge, serverless S3 / Cloudflare R2 / MinIO / Aliyun OSS, conflict-free WebDAV, and single-container Docker self-hosted sync with `25s` WebSocket keepalive & optional WebCrypto E2EE |

## Engineering Highlights

- **Four synchronized desktop views, semantic quick-connect ports, live transclusion, `@citekey` bibliography & native Word `<w:tbl>` publishing (`Ctrl/Cmd + 1 / 2 / 3 / 4`).** Drag quick-connect ports from any card edge, double-click connectors to edit semantic relation labels (`支持 / 反例 / 因果 / 推导 / 对比`) or drag midpoint bend handles, copy/paste across boards (`Ctrl/Cmd + C / V / D`), drag-reparent Mind Map nodes, and drill into nested **Sub-Board Portals**. The block editor round-trips GFM tables, lazy-loaded offline KaTeX equations (`$inline$` / `$$block$$`), embedded `cure-blob://` images, 5 GFM callout types, live `![[Card#Section]]` transclusions (with branch-scoped `maxDepth = 3` cycle protection), and inline `[[` / `![[` / `#` / `@citekey` autocomplete—compiling deduplicated `GB/T 7714` or `APA 7` reference lists and exporting offline to Word `.docx` (with native OOXML `<w:tbl>` tables & Word footnotes), print-ready `.html`, `.zip`, or `.md`.
- **Hybrid multi-LOD rendering, full-history `.curebak` archives, streaming Markdown folder importer & headless `@cure/cli`.** Uses `rbush` R-Tree viewport culling (~63 DOM cards at 90% zoom; `8.00 ms/frame` `<canvas>` batch pass for 9,200 visible cards out of 10,000). Preserves 50-revision per-card histories (`vault/history/*.jsonl`) inside SHA-256 verified `.curebak` backups with atomic rollback, streams nested Markdown & attachment folders into SQLite + CAS `blobs/<sha256>`, and ships `@cure/cli` (`backup`, `verify`, `export`, `import`, and causal Yjs headless MCP operations).
- **Native Android `.apk` (`4.95 MB`) & lossless academic mobile companion (`@cure/mobile`).** Achieves 1:1 bidirectional ProseMirror Yjs parity with desktop tables, KaTeX math, `cure-blob://` images, callouts, and `![[transclusions]]`, paired with keyboard-docked `[[` / `![[` / `#` touch autocomplete chips and a 30-revision IndexedDB v3 card history drawer (`sync-conflict` snapshots + line diffs). Includes a custom `OkHttp3` native bridge, inbound & outbound Android `ACTION_SEND` Share (text, styled rice-paper quote PNGs, full manuscripts, PDFs, and images), offline `MediaRecorder` voice notes, and a **100% offline 3-page canvas LRU PDF reader** with 60fps two-finger pinch-zoom (`160ms` debounced high-DPR re-rasterization) and synced PDF figure/annotation drawers.
- **Resilient `VaultStreamClient` WebSocket heartbeats & 4-mode auto-sync.** Unifies live `/v1/ws` wakeups across desktop and Android (`25s` `{ type: 'ping' }` keepalive, dead-proxy socket cycling, `4001` JWT refresh with revoked-device backoff guard, and `pause()`/`resume()`/`onOnline()` hooks), while automatically triggering background sync across LAN QR, serverless S3/R2/MinIO/OSS, append-only WebDAV (`heads/` `O(1)` idle poll), and Docker self-hosted targets.
- **Academic 2-column PDF smart selection, `2x DPR` figure snipping, `.bib`/`.ris` ingestion & full-corpus `source_fts`.** Reconstructs two-column PDF selections, snips `2x DPR` figure regions with cached WinRT OCR captions, imports `.bib`/`.ris` metadata matched to local PDFs, indexes all digital PDF pages, imported documents, and annotations into FTS5 (`Ctrl+K` `<mark>` highlights + `#parent/child` / `is:pdf` / `is:unplaced` facets), and extracts Daybook blocks atomically into whiteboard cards.

## Quick Start & Build

### Prebuilt Windows & Android Binaries

Download `Cure-Setup-0.5.0-x64.exe`, `Cure-Portable-0.5.0-x64.exe`, or `Cure-Android-0.5.0.apk` (with `SHA256SUMS.txt`) from [GitHub Releases](https://github.com/nunupull/cure/releases/latest).

### Local Development

Requires **Node.js 24+** (uses built-in `node:sqlite`, no native C++ build toolchain required):

```bash
npm install
npm run dev                 # Launch Electron desktop app (includes LAN QR mobile bridge)
npm run dev:mobile          # Launch @cure/mobile dev server on port 5178
npm run dev:sync            # Launch local self-hosted sync server (http://127.0.0.1:8787)
npm run typecheck           # Typecheck all 6 workspaces
npm test                    # Verify OKLCH WCAG contrast + unit & 3-end sync integration tests
npm run build               # Build mobile, desktop, sync-server & CLI bundles
npm run verify:release      # Verify single-source version alignment & governance gates
```

## Self-Hosted Sync Server (Docker)

```bash
cd apps/sync-server
cp .env.example .env
# Generate a random secret with `openssl rand -hex 32` for CURE_JWT_SECRET
docker compose up -d --build
```

The container listens on `127.0.0.1:8787` and stores state in the `cure_sync_data` volume. Front it with Caddy or Nginx (see `apps/sync-server/Caddyfile.example`) for HTTPS, register your first account from desktop Sync Settings, set `CURE_ALLOW_SIGNUP=false`, and open the same HTTPS domain on your phone to install the offline PWA to your home screen.

## FAQ

| Question / Symptom | Resolution |
| --- | --- |
| How does Cure convert a 2D whiteboard into a continuous Markdown manuscript? | Red sequence connectors form an explicit directed graph projected live into ordered manuscript sections; blue links appear as margin notes, and edits in either view mutate the same underlying `Y.Doc` CRDT. |
| Why does Cure require Node.js 24+ instead of bundling `better-sqlite3`? | Node 24 ships `node:sqlite` natively with WAL mode, foreign keys, FTS5, and pre-migration `.bak` snapshots, eliminating cross-platform C++ ABI rebuild failures. |
| What happens if I switch sync servers or accounts? | Local SQLite vaults, outbox queues, attachments, and pull cursors are strictly isolated by normalized `(serverOrigin, vaultId)`. Switching targets aborts in-flight sync and never pushes old edits to a new account. |
| How does WebDAV or S3 object-storage sync avoid database corruption when two devices edit offline? | Cure never uploads or overwrites a monolithic SQLite `.db` file; each device writes immutable HLC/Yjs op batches under `cure-vault-v1/ops/<deviceId>/` (with `heads/<deviceId>.json` `O(1)` idle polling on WebDAV and `ListObjectsV2` `start-after` `O(unseen)` pulls on S3/R2/MinIO/OSS) plus SHA-256 verified CAS attachments under `blobs/`. |
| Can I share PDFs from Android apps offline, snip PDF figures, and edit KaTeX/tables without flattening Markdown? | Yes. Android's Share sheet imports PDFs and images straight into the local CAS vault (syncing them to desktop once online); desktop's PDF reader snips `2x DPR` figure regions with OCR captions, and the block editor round-trips GFM tables, offline KaTeX math, `cure-blob://` images, and callouts losslessly. |
| Can I leave Cure without losing my writing? | Yes. All notes live locally in plaintext-accessible SQLite, export to `.curebak` verified archives, standard Markdown (`.md`), Word (`.docx`), HTML (`.html`), and JSON Canvas 1.0 (`.canvas`). |

## Repository Layout

- `apps/desktop/` — Electron desktop app (`node:sqlite` WAL worker, LAN mobile bridge, React UI)
- `apps/mobile/` — Offline-first mobile PWA (`@cure/mobile`, IndexedDB queue, WYSIWYG & spatial gestures)
- `apps/sync-server/` — Single-container self-hosted sync server (Fastify + WebSocket + SQLite + hosted PWA)
- `packages/core/` — Core entities, `rbush` spatial index, 2D-to-1D projection, HLC clock, hybrid search, import/export
- `packages/design-tokens/` — OKLCH light/dark tokens with automated WCAG contrast verification
- `packages/sync-protocol/` — Zod protocol contracts, optional E2EE, AIMD adaptive sync state machine
- `packages/cli/` — Local CLI

## Related Local-First Workflow Tools

Indexed alongside all sibling local-first MIT tools at [nunupull.github.io](https://nunupull.github.io/):

| Workflow Stage | Project | Role |
| --- | --- | --- |
| Online Web Reading | [ContextFlow](https://github.com/nunupull/contextflow) | Document-aware bilingual web translation, formula preservation & local wordbook |
| Foreign Video & Lectures | [SubFlow](https://github.com/nunupull/subflow) | Live tab ASR, semantic sentence merging & local media bilingual subtitles |
| Printable Study Handouts | [Foreign Press PDF](https://github.com/nunupull/foreign-press-pdf) | Convert English articles into printable LaTeX bilingual PDFs with page-aligned vocabulary |
| Offline Paper & Book Scanning | [OrthoScan](https://github.com/nunupull/ortho-scan) | Zero-dependency physical-optics 3D desk crop, ARAP flatten, deshadow & spectral unmix to `~34 KB` searchable MRC PDF |
| Spatial Research & Writing | **Cure** (this repo) | Local-first spatial whiteboard, PDF reader & continuous manuscript workspace |
| Desktop Audio Engineering | [Meteor Studio](https://github.com/nunupull/meteor-studio) | 32-stage double-precision PEQ, loudness-matched blind testing & Equalizer APO bridge |

## License

Released under the [MIT License](LICENSE).
