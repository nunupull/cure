<div align="center">
  <img src="apps/desktop/build/icon.svg" width="72" height="72" alt="">
  <h1>Cure</h1>
  <p>A local-first knowledge and long-form writing workspace combining a 2D spatial whiteboard, real-time synced linear manuscripts, a native Android app &amp; offline-first mobile PWA, append-only WebDAV sync, and a single-container self-hosted sync server.</p>
  <p><a href="./README.md">简体中文</a> · <a href="https://nunupull.github.io/cure/">Interactive Website &amp; Mobile Sandbox</a> · <a href="https://github.com/nunupull/cure/releases/latest">Download Windows &amp; Android Release (v0.3.0)</a> · <a href="./docs/architecture.md">Architecture</a> · <a href="./llms.txt">llms.txt</a></p>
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
| Spatial layout to continuous manuscript | Single-column linear editing only | Good for ideation; drafting requires manual copy-out | Grouping exists, rarely paired with live manuscript projection & transition notes | Four live synchronized views (Whiteboard / Split / Manuscript / Mind Map) backed by one shared Yjs `Y.Doc`, plus offline Word `.docx` export (with native Word footnotes & embedded images), print-ready `.html`, and `.zip` bundles |
| Mobile capture & organization | Typing raw Markdown syntax on phones is slow | Dragging desktop canvases on 6-inch screens is clumsy | Often a light viewer or capture-only inbox | Signed native Android `.apk` & offline-first PWA (`@cure/mobile`): system Share-to-Cure, home-screen shortcuts, 3-page LRU offline PDF reader, WYSIWYG editing, edge margin notes, pinch-to-spatial overview |
| Literature reading to writing | Relies on external PDF readers and copy-paste | Static screenshots or file links only | Cloud-dependent parsing | Streaming HTTP `206 Range` PDF reader, 2-column academic PDF smart text selection & hyphen repair, Windows WinRT offline OCR, local `.docx`/`.pptx`/`.xlsx`/`.epub` parsing, bidirectional margin citation jumps |
| Data ownership & multi-device sync | Local Markdown or paid cloud | Cloud project workspaces | Closed cloud subscription | Built-in `node:sqlite` WAL + `.curebak` SHA-256 verified archive; zero-config LAN QR sync, conflict-free append-only WebDAV sync (Nextcloud / Synology NAS / Nutstore / Alist), and single-container Docker self-hosted sync with optional WebCrypto E2EE |

## Engineering Highlights

- **Four synchronized desktop views, nested sub-boards & multi-format publishing (`Ctrl/Cmd + 1 / 2 / 3 / 4`).** Place nested **Sub-Board Portal** cards (with live constellation previews, BFS DAG cycle protection, and breadcrumb navigation), reuse the same atomic `Leaf` across multiple boards, collapse group sections, and connect cards with red sequence lines and blue reference margin notes. Export finished manuscripts completely offline to standards-compliant Word `.docx` (converting margin notes and literature quotes into native Word footnotes with embedded local images), single-file print-ready `.html`, portable `.zip` Markdown bundles, or `.md`.
- **Hybrid multi-LOD rendering & non-destructive card time machine.** Uses `rbush` R-Tree viewport culling to mount only visible DOM editors up close (~63 DOM cards at 90% zoom) and switches to a single `<canvas>` batch pass when zoomed out (`8.00 ms/frame` for 9,200 visible cards out of 10,000 with `0` mounted DOM cards). Maintains a content-addressed 50-revision per-card history (`vault/history/<leafId>.jsonl`) capturing edits and remote sync overwrites (`sync-conflict`) with Myers line diffs and 1-click restoration.
- **Native Android `.apk` & offline-first mobile PWA (`@cure/mobile`).** Ships a signed Android release APK powered by Capacitor 7 and a custom `OkHttp3` native bridge (bypassing WebView CORS/Mixed-Content blocks for LAN HTTP, self-hosted servers, and WebDAV `PROPFIND`/`MKCOL`), Android system Share sheet (`ACTION_SEND`), home-screen shortcuts (`新建纸卡` / `今日日记`), an 11-level hardware back stack, and a **100% offline 3-page canvas LRU PDF reader** (`DPR <= 2`, IndexedDB SHA-256 verified blob store, and 1-tap page-anchored whiteboard excerpts).
- **Three user-configurable sync modes & `cure-sync://v1/` 1-tap pairing.** Sync over home Wi-Fi via LAN QR bridge, over any WebDAV drive or home NAS (`<url>/cure-vault-v1/` immutable append-only op batches + SHA-256 verified CAS blobs—never overwriting a monolithic `.db` file), or via the single-container `apps/sync-server` Docker server with 1-click `docker-compose.yml` generation, connection diagnostics, and optional AES-256-GCM zero-knowledge E2EE.
- **Academic 2-column PDF smart selection, hierarchical tag Kanban & WinRT OCR.** Reconstructs multi-line selections across two-column academic PDFs without interleaving left/right columns, repairs soft line-wrap hyphens (`algo-\nrithm -> algorithm`), jumps bidirectionally between PDF page margins and excerpted whiteboard cards, organizes `#parent/child` tag hierarchies in Table & Kanban views, and detects unlinked plain-text mentions for 1-click `[[backlinking]]`.

## Quick Start & Build

### Prebuilt Windows & Android Binaries

Download `Cure-Setup-0.3.0-x64.exe`, `Cure-Portable-0.3.0-x64.exe`, or `Cure-Android-0.3.0.apk` (with `SHA256SUMS.txt`) from [GitHub Releases](https://github.com/nunupull/cure/releases/latest).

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
| How does WebDAV sync avoid database corruption when two devices edit offline? | Cure never uploads or overwrites a monolithic SQLite `.db` file over WebDAV; each device writes immutable HLC/Yjs op batches under `cure-vault-v1/ops/<deviceId>/` and content-addressed attachments under `blobs/<sha256>` verified by SHA-256 checksums. |
| Can I read large academic PDFs offline on Android and export Word `.docx` drafts on desktop? | Yes. The Android `.apk` caches SHA-256 verified PDFs in IndexedDB and renders them offline within a strict 3-page canvas LRU window; desktop exports `.docx` manuscripts with native Word footnotes and embedded local images completely offline. |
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
