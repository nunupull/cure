<div align="center">
  <img src="apps/desktop/build/icon.svg" width="72" height="72" alt="">
  <h1>Cure</h1>
  <p>A local-first knowledge and long-form writing workspace combining a 2D spatial whiteboard, real-time synced linear manuscripts, a lossless academic block editor, a native Android app &amp; offline-first mobile PWA, serverless S3 / R2 / MinIO &amp; append-only WebDAV sync, and a single-container self-hosted sync server.</p>
  <p><a href="./README.md">简体中文</a> · <a href="https://nunupull.github.io/cure/">Interactive Website &amp; Mobile Sandbox</a> · <a href="https://github.com/nunupull/cure/releases/latest">Download Windows &amp; Android Release (v1.0.1)</a> · <a href="./docs/architecture.md">Architecture</a> · <a href="./llms.txt">llms.txt</a></p>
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
| Spatial layout to continuous manuscript | Single-column linear editing only | Good for ideation; drafting requires manual copy-out | Grouping exists, rarely paired with live manuscript projection & transition notes | Five live synchronized views (Whiteboard with research templates, atomic sub-board undo & concentric geometry / Split / `200+`-card `Static-Until-Active` Manuscript with persistent per-card `Y.UndoManager`, two-pass Tufte marginalia, 60fps outline drag-reorder & 4-stock 3-voice `Aa` popover / Mind Map / `Ctrl+5` progressive `Int32Array` SoA Knowledge Graph filtering `10k` nodes in `8.29 ms`) with zero-defect Chinese IME composition guard, lossless ProseMirror AST card split, GFM tables, offline KaTeX math, `![[Card#Section]]` transclusions, `@citekey` citations & `GB/T 7714` / `APA 7` bibliography, plus pre-export draft-flushed offline `.pdf`, Word `.docx`, lossless `.canvas`, vector `.svg`, `.bib`, `.html`, and `.zip` export |
| Mobile & tablet capture & reading | Typing raw Markdown syntax on phones is slow | Dragging desktop canvases on 6-inch screens is clumsy | Often a light viewer or capture-only inbox | Signed native Android `.apk` (`5.01 MiB`, IDB v4 `STORE_BLOB_META` zero-OOM large-PDF architecture, `2,000`-card `MobileVirtualStream`, Android 13+ `<monochrome>` adaptive icon, dynamic 4-paper-stock status bar & Android 11–15 streaming-HTTP hardened) & offline PWA: responsive `>= 768px` tablet/foldable split-pane workspace, Android 15 `visualViewport` keyboard avoidance & Gboard selection guard, 1-tap academic card templates, mobile PDF TOC & 5-color highlight annotation authoring, 30-revision history, `44px` scrubber voice player, and 12-sheet ARIA accessibility |
| Literature reading to writing | Relies on external PDF readers and copy-paste | Static screenshots or file links only | Cloud-dependent parsing | Streaming HTTP `206 Range` PDF reader (`currentPage ± 12` 400-page virtualization, collapsible `pdfDoc.getOutline()` TOC sidebar, fit-width/fit-page/single-page modes, direct page jump & keyboard nav), 2-column academic PDF smart selection, `2x DPR` figure snipping + local OCR captions, `.bib`/`.ris` import/export, `< 10 ms` two-stage FTS5 + `Float32Array` hybrid search, and streaming Prefix-Cached BYOK AI assistant grounded in PDF pages |
| Data ownership & multi-device sync | Local Markdown or paid cloud | Cloud project workspaces | Closed cloud subscription | Built-in `node:sqlite` WAL (Schema v6 `search_fts_map` `O(log N)` point-upsert + bounded `800 ms` zero-loss shutdown flush & `0`-byte `-wal` checkpoint + `@electron/fuses` binary hardening) + optional `CUREBAK2` AES-256-GCM encrypted `.curebak` archives + rolling daily auto-backup + `cure restore --db` & `cure gc`; 4 chaos-verified sync modes: LAN QR, serverless S3/R2/MinIO/OSS, conflict-free WebDAV (`If-Match` merged checkpoints + 8-cycle head recovery + `120 s` HLC drift clamp + multi-epoch E2EE keyring), and multi-arch GHCR Docker sync server (`backup`, `compact-ops`, `gc-blobs`, `/stats`, `8/min` login rate limit) |

## Engineering Highlights

- **`10,000`-card physical-floor speedups, SQLite Schema v6 `search_fts_map` & `Static-Until-Active` manuscripts.** Incremental `VaultRelationIndex` cuts single-card save relation updates in `LeafInspectorDrawer` from `218.9 ms` to `10.09 ms` (`0.000 ms` when closed); `KnowledgeGraph` two-stage topology caching + `6`-iter/rAF `Int32Array` SoA force stepping drops `10k`-node initial UI response from `2,215.5 ms` to `41.4 ms` and filter/2-hop keystrokes from `1,166 ms` to `8.29 ms` (`140.6x` faster); `LedgerView` builds `10k` rows in `9.81 ms` (`22.2x` faster) and `flow.ts` `PlacementRankMinHeap` projects `1,000` cards in `4.01 ms`; SQLite Schema v6 `search_fts_map` (`WITHOUT ROWID`) delivers `O(log N)` FTS5 point-upserts (`25.4x` faster) with `< 10 ms` Stage-1 CJK exact/phrase progressive search; `200+`-card manuscripts mount `0..1` active ProseMirror `EditorView` (`posAtCoords` caret handoff) with central `imeGuard.ts` Chinese Pinyin IME protection and fullwidth `【【`/`！【【`/`／`/`＃`/`＠` triggers.
- **Four human-curated OKLCH paper stocks, modular `>= 12px` bilingual typography & zero-loss desktop lifecycle (`Ctrl/Cmd + 1..5`).** Ships 4 paper & ink stocks (`xuan`, `linen`, `porcelain`, `travertine`) × Light/Dark (`8` matrices verified 100% sRGB + WCAG AA+/AAA + APCA-W3 `|Lc|`, Bezold-Brücke ink-coupled shadows, native window chrome tinting, zero-FOUC bootstrap), 3 reading voices (`sans`, `serif`, `mixed`), 3 scales (`compact`, `standard`, `relaxed` with `max(12px, ...)` floor guards), two-pass collision-free Tufte marginalia, bounded `800 ms` `flush-before-close` + ordered `SqlitePool.close()` (`0`-byte `-wal` truncation), multi-monitor/high-DPI `sanitizeWindowBoundsForDisplays`, `currentPage ± 12` 400-page PDF virtualization, and `@electron/fuses` security fuse hardening.
- **Chaos-verified multi-device convergence, clock-skew defense, `CUREBAK2` encrypted `.curebak` & `cure restore --db` safety.** Verified under 3-peer Mulberry32 out-of-order/partition/clock-skew chaos and 24-mutation `CUREBAK2` byte-fuzzing: includes post-compaction `yjs_snapshots` cold-load hydration, causal `buildMarkdownYjsUpdate` synthesis on LWW `contentMd` ops, monotonic join-semilattice `daybook_claims_json`, `120 s` client HLC drift clamping + server `422 clock_skew_exceeded`, WebDAV 8-cycle head recovery + conditional `If-Match` read-merge-compact checkpoints + single-statement MVCC snapshots, `15 min` client blob GC grace, and lock/session-safe `cure restore --db`.
- **Native Android `.apk` (`5.01 MiB`), IDB v4 zero-OOM blob split, `2,000`-card virtual stream & `>= 768px` tablet split-pane (`@cure/mobile`).** IndexedDB v4 `STORE_BLOB_META` decouples blob metadata from multi-megabyte binary payloads with protected LRU eviction and mutex-serialized atomic outbox consumption (`resyncRequested` dirty latch); ships `2,000`-card `MobileVirtualStream`, Android 15 `visualViewport` keyboard avoidance, Gboard toolbar selection preservation, 12-sheet `role="dialog"` / `aria-modal="true"` accessibility, 4-paper-stock dynamic status bar, Android 13–15 `<monochrome>` icon, and mobile PDF 5-color highlight authoring.
- **Streaming Prefix-Cached BYOK AI assistant (9 providers + live `/models` discovery) & multi-arch GHCR `apps/sync-server`.** Ships built-in presets & candidate model chips across 9 providers (`Ollama`, `DeepSeek`, `OpenAI`, `Google Gemini`, `Anthropic`, `SiliconFlow`, `Bailian`, `OpenRouter`, `Groq`) with 1-click `/models` auto-discovery (`<= 150` models), automatic Gemini `/v1beta/openai` & Anthropic header normalization, byte-stable static system prompt KV Prefix Caching, SSE streaming with instant `AbortController` cancellation, and `search_sources` & `get_source_annotations` tools; pairs with `apps/sync-server` (`linux/amd64` & `linux/arm64` GHCR images, `SIGTERM` `1001` WS drain, `10 s` `/v1/auth/refresh` retry grace, idempotent CAS `PUT`, `gc-blobs`, `compact-ops`, and hot `backup`).

## Quick Start & Build

### Prebuilt Windows & Android Binaries

Download `Cure-Setup-1.0.1-x64.exe`, `Cure-Portable-1.0.1-x64.exe`, or `Cure-Android-1.0.1.apk` (with `SHA256SUMS.txt`) from [GitHub Releases](https://github.com/nunupull/cure/releases/latest).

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
