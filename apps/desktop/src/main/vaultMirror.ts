/**
 * Optional bidirectional local folder mirror ("live folder") for Cure.
 *
 * Exports active leaves to `<dir>/leaves/*.md` (UTF-8 YAML frontmatter with `cure_id`)
 * and active desks to `<dir>/desks/*.canvas` (Open JSON Canvas 1.0), and watches
 * `<dir>/leaves/` to ingest external Markdown edits back into SQLite with SHA-256
 * echo suppression and generation guards.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  HlcClock,
  exportDeskToJsonCanvas,
  extractTitleFromMarkdown,
  markdownToPlainText,
  sanitizeFilename,
  type Leaf,
  type VaultSnapshot
} from '@cure/core';
import { resolveSafeChild } from './config';
import type { SqlitePool } from './db/pool';
import { buildUpsertSearchFtsStmts } from './db/searchFtsHelper';
import { loadLeafYjsChunksInDb } from './syncRepository';
import { buildMarkdownYjsUpdate } from './yjsReconcile';

export interface VaultMirrorStatus {
  enabled: boolean;
  dir: string | null;
  leafCount: number;
  deskCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
}

export interface VaultMirrorDeps {
  loadSnapshot: () => Promise<VaultSnapshot>;
  getPool: () => SqlitePool;
  onExternalChange: () => void;
  tickHlc?: () => Promise<string>;
}

const MAX_EXTERNAL_FILE_BYTES = 5 * 1024 * 1024;
const EXTERNAL_DEBOUNCE_MS = 450;
const FRONTMATTER_RX = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const CURE_ID_LINE_RX = /^cure_id[ \t]*:[ \t]*(.+?)[ \t]*$/m;
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function normalizeFsKey(filePath: string): string {
  return CASE_INSENSITIVE_FS ? filePath.toLowerCase() : filePath;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await fsp.writeFile(tmpPath, content, 'utf8');
  try {
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      await fsp.writeFile(filePath, content, 'utf8');
      return;
    }
    throw err;
  }
}

function buildMirrorFilename(
  title: string,
  fallbackTitle: string,
  id: string,
  ext: string,
  usedKeys: ReadonlySet<string>
): string {
  const baseTitle = title || fallbackTitle;
  const suffix = id.slice(-8);
  const primary = sanitizeFilename(`${baseTitle}--${suffix}`, ext, 110);
  if (!usedKeys.has(normalizeFsKey(primary))) {
    return primary;
  }
  const shortened = sanitizeFilename(`${baseTitle.slice(0, 72)}--${suffix}`, ext, 110);
  if (!usedKeys.has(normalizeFsKey(shortened))) {
    return shortened;
  }
  const hashSuffix = sha256(id).slice(0, 8);
  return sanitizeFilename(`${baseTitle.slice(0, 60)}--${suffix}-${hashSuffix}`, ext, 110);
}

function unquoteYamlScalar(rawValue: string): string {
  const value = rawValue.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      return value.slice(1, -1).trim();
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'").trim();
  }
  return value;
}

export function serializeLeafToMirrorMarkdown(leaf: Leaf): string {
  const updatedAtIso = Number.isFinite(leaf.updatedAt)
    ? new Date(leaf.updatedAt).toISOString()
    : new Date(0).toISOString();
  const tagsLiteral = leaf.tags.map((tag) => JSON.stringify(tag)).join(', ');
  const header = [
    '---',
    `cure_id: ${JSON.stringify(leaf.id)}`,
    `title: ${JSON.stringify(leaf.title)}`,
    `status: ${JSON.stringify(leaf.status)}`,
    `tags: [${tagsLiteral}]`,
    `updated_at: ${JSON.stringify(updatedAtIso)}`,
    '---'
  ].join('\n');
  const body = leaf.contentMd.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  return body ? `${header}\n\n${body}\n` : `${header}\n\n`;
}

export function parseMirrorMarkdown(raw: string): { cureId: string | null; body: string } {
  const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const match = FRONTMATTER_RX.exec(withoutBom);
  if (!match) {
    return { cureId: null, body: withoutBom.replace(/\r\n?/g, '\n').trim() };
  }
  const frontmatter = match[1] ?? '';
  const body = withoutBom.slice(match[0].length).replace(/\r\n?/g, '\n').trim();
  const idMatch = CURE_ID_LINE_RX.exec(frontmatter);
  if (!idMatch?.[1]) {
    return { cureId: null, body };
  }
  const cureId = unquoteYamlScalar(idMatch[1]);
  return { cureId: cureId.length > 0 ? cureId : null, body };
}

async function readStaleCureLeafId(filePath: string): Promise<string | null> {
  try {
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile() || stat.size > MAX_EXTERNAL_FILE_BYTES) return null;
    const raw = await fsp.readFile(filePath, 'utf8');
    return parseMirrorMarkdown(raw).cureId;
  } catch {
    return null;
  }
}

async function readCureCanvasDeskId(filePath: string): Promise<string | null> {
  try {
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile() || stat.size > MAX_EXTERNAL_FILE_BYTES) return null;
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as { cureVersion?: unknown; desk?: { id?: unknown } } | null;
    if (
      parsed &&
      typeof parsed.cureVersion === 'number' &&
      parsed.desk &&
      typeof parsed.desk.id === 'string' &&
      parsed.desk.id.length > 0
    ) {
      return parsed.desk.id;
    }
    return null;
  } catch {
    return null;
  }
}

export class VaultMirrorManager {
  private status: VaultMirrorStatus = {
    enabled: false,
    dir: null,
    leafCount: 0,
    deskCount: 0,
    lastSyncedAt: null,
    lastError: null
  };
  private watcher: fs.FSWatcher | null = null;
  private exportTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly fileTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastWrittenHash = new Map<string, string>();
  private managedLeafFiles = new Set<string>();
  private managedDeskFiles = new Set<string>();
  private fallbackClock: HlcClock | null = null;
  private generation = 0;
  private opChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: VaultMirrorDeps) {}

  getStatus(): VaultMirrorStatus {
    return { ...this.status };
  }

  async start(dir: string): Promise<VaultMirrorStatus> {
    this.stop();
    const trimmed = dir.trim();
    if (!trimmed) {
      this.status.lastError = 'Mirror directory cannot be empty';
      return this.getStatus();
    }

    const resolvedDir = path.resolve(trimmed);
    const leavesDir = path.join(resolvedDir, 'leaves');
    const desksDir = path.join(resolvedDir, 'desks');
    const gen = this.generation;

    try {
      await fsp.mkdir(leavesDir, { recursive: true });
      await fsp.mkdir(desksDir, { recursive: true });
      if (gen !== this.generation) return this.getStatus();

      this.status = {
        enabled: true,
        dir: resolvedDir,
        leafCount: 0,
        deskCount: 0,
        lastSyncedAt: null,
        lastError: null
      };

      await this.enqueueOp(() => this.syncAllToDiskOnce(gen));
      if (gen !== this.generation) return this.getStatus();

      const watcher = fs.watch(leavesDir, { persistent: false }, (eventType, filename) => {
        if (gen !== this.generation || !filename) return;
        if (eventType !== 'change' && eventType !== 'rename') return;
        if (!filename.toLowerCase().endsWith('.md')) return;
        this.scheduleExternalIngest(filename, gen);
      });
      watcher.on('error', (err) => {
        if (gen !== this.generation) return;
        this.status.lastError = errorMessage(err);
      });
      this.watcher = watcher;
      return this.getStatus();
    } catch (err) {
      if (gen === this.generation) {
        this.stop();
        this.status.lastError = errorMessage(err);
      }
      return this.getStatus();
    }
  }

  stop(): void {
    this.generation += 1;
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore watcher close errors
      }
      this.watcher = null;
    }
    if (this.exportTimer) {
      clearTimeout(this.exportTimer);
      this.exportTimer = null;
    }
    for (const timer of this.fileTimers.values()) {
      clearTimeout(timer);
    }
    this.fileTimers.clear();
    this.lastWrittenHash.clear();
    this.managedLeafFiles.clear();
    this.managedDeskFiles.clear();
    this.status.enabled = false;
    this.status.dir = null;
  }

  scheduleExport(delayMs = 800): void {
    if (!this.status.enabled || !this.status.dir) return;
    if (this.exportTimer) {
      clearTimeout(this.exportTimer);
    }
    const gen = this.generation;
    const timer = setTimeout(() => {
      this.exportTimer = null;
      if (gen !== this.generation || !this.status.enabled) return;
      void this.enqueueOp(() => this.syncAllToDiskOnce(gen));
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.exportTimer = timer;
  }

  async syncAllToDisk(): Promise<VaultMirrorStatus> {
    if (!this.status.enabled || !this.status.dir) {
      return this.getStatus();
    }
    const gen = this.generation;
    await this.enqueueOp(() => this.syncAllToDiskOnce(gen));
    return this.getStatus();
  }

  async handleExternalFileChange(filename: string): Promise<void> {
    if (!this.status.enabled || !this.status.dir) return;
    await this.enqueueExternalChange(filename, this.generation);
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private scheduleExternalIngest(filename: string, gen: number): void {
    const key = normalizeFsKey(filename);
    const prev = this.fileTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.fileTimers.delete(key);
      if (gen !== this.generation || !this.status.enabled) return;
      void this.enqueueExternalChange(filename, gen);
    }, EXTERNAL_DEBOUNCE_MS);
    timer.unref?.();
    this.fileTimers.set(key, timer);
  }

  private async enqueueExternalChange(filename: string, gen: number): Promise<void> {
    const changed = await this.enqueueOp(() => this.processExternalFileChange(filename, gen));
    if (changed && gen === this.generation && this.status.enabled) {
      this.deps.onExternalChange();
    }
  }

  private async writeIfChanged(filePath: string, content: string, hash: string, gen: number): Promise<void> {
    const fileKey = normalizeFsKey(filePath);
    const cachedHash = this.lastWrittenHash.get(fileKey);
    const exists = await pathExists(filePath);
    if (gen !== this.generation) return;

    if (exists && cachedHash === hash) {
      return;
    }

    // On restart (cold cache), avoid rewriting unchanged files on disk.
    if (exists && cachedHash === undefined) {
      try {
        const stat = await fsp.lstat(filePath);
        if (stat.isFile() && stat.size <= MAX_EXTERNAL_FILE_BYTES) {
          const existingRaw = await fsp.readFile(filePath, 'utf8');
          if (gen !== this.generation) return;
          if (sha256(existingRaw) === hash) {
            this.lastWrittenHash.set(fileKey, hash);
            return;
          }
        }
      } catch {
        // fall through and overwrite with current snapshot
      }
    }

    if (gen !== this.generation) return;
    // Record hash before writing so immediate fs.watch events are suppressed as echoes.
    this.lastWrittenHash.set(fileKey, hash);
    try {
      await writeFileAtomic(filePath, content);
    } catch (err) {
      if (cachedHash === undefined) {
        this.lastWrittenHash.delete(fileKey);
      } else {
        this.lastWrittenHash.set(fileKey, cachedHash);
      }
      throw err;
    }
  }

  private async syncAllToDiskOnce(gen: number): Promise<void> {
    if (gen !== this.generation || !this.status.enabled || !this.status.dir) return;
    const rootDir = this.status.dir;
    const leavesDir = path.join(rootDir, 'leaves');
    const desksDir = path.join(rootDir, 'desks');

    try {
      await fsp.mkdir(leavesDir, { recursive: true });
      await fsp.mkdir(desksDir, { recursive: true });

      const snapshot = await this.deps.loadSnapshot();
      if (gen !== this.generation || !this.status.enabled || this.status.dir !== rootDir) return;

      const activeLeaves = snapshot.leaves
        .filter((leaf) => leaf.deletedAtHlc === null)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const leavesById = new Map<string, Leaf>(activeLeaves.map((leaf) => [leaf.id, leaf]));

      const expectedLeafFiles = new Set<string>();
      for (const leaf of activeLeaves) {
        if (gen !== this.generation) return;
        const fileName = buildMirrorFilename(leaf.title, 'untitled', leaf.id, 'md', expectedLeafFiles);
        expectedLeafFiles.add(normalizeFsKey(fileName));
        const filePath = path.join(leavesDir, fileName);
        const serialized = serializeLeafToMirrorMarkdown(leaf);
        await this.writeIfChanged(filePath, serialized, sha256(serialized), gen);
      }

      if (gen !== this.generation) return;
      const leafEntries = await fsp.readdir(leavesDir, { withFileTypes: true });
      for (const entry of leafEntries) {
        if (gen !== this.generation) return;
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
        const nameKey = normalizeFsKey(entry.name);
        if (expectedLeafFiles.has(nameKey)) continue;
        const stalePath = path.join(leavesDir, entry.name);
        let shouldRemove = this.managedLeafFiles.has(nameKey);
        if (!shouldRemove) {
          const cureId = await readStaleCureLeafId(stalePath);
          // Every active leaf's canonical filename is already in `expectedLeafFiles`,
          // so any other Cure-tagged file here is either deleted or renamed across restart.
          if (cureId !== null) {
            shouldRemove = true;
          }
        }
        if (shouldRemove) {
          await fsp.rm(stalePath, { force: true });
          this.lastWrittenHash.delete(normalizeFsKey(stalePath));
        }
      }
      if (gen !== this.generation) return;
      this.managedLeafFiles = expectedLeafFiles;

      const activeDesks = snapshot.desks
        .filter((desk) => desk.deletedAtHlc === null)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      const expectedDeskFiles = new Set<string>();
      for (const desk of activeDesks) {
        if (gen !== this.generation) return;
        const fileName = buildMirrorFilename(desk.title, 'desk', desk.id, 'canvas', expectedDeskFiles);
        expectedDeskFiles.add(normalizeFsKey(fileName));
        const filePath = path.join(desksDir, fileName);
        const canvasJson =
          JSON.stringify(
            exportDeskToJsonCanvas({
              desk,
              folios: snapshot.folios,
              placements: snapshot.placements,
              threads: snapshot.threads,
              leavesById
            }),
            null,
            2
          ) + '\n';
        await this.writeIfChanged(filePath, canvasJson, sha256(canvasJson), gen);
      }

      if (gen !== this.generation) return;
      const deskEntries = await fsp.readdir(desksDir, { withFileTypes: true });
      for (const entry of deskEntries) {
        if (gen !== this.generation) return;
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.canvas')) continue;
        const nameKey = normalizeFsKey(entry.name);
        if (expectedDeskFiles.has(nameKey)) continue;
        const stalePath = path.join(desksDir, entry.name);
        let shouldRemove = this.managedDeskFiles.has(nameKey);
        if (!shouldRemove) {
          const deskId = await readCureCanvasDeskId(stalePath);
          // Every active desk's canonical filename is already in `expectedDeskFiles`,
          // so any other Cure-tagged canvas file here is either deleted or renamed across restart.
          if (deskId !== null) {
            shouldRemove = true;
          }
        }
        if (shouldRemove) {
          await fsp.rm(stalePath, { force: true });
          this.lastWrittenHash.delete(normalizeFsKey(stalePath));
        }
      }
      if (gen !== this.generation) return;
      this.managedDeskFiles = expectedDeskFiles;

      this.status.leafCount = activeLeaves.length;
      this.status.deskCount = activeDesks.length;
      this.status.lastSyncedAt = Date.now();
      this.status.lastError = null;
    } catch (err) {
      if (gen === this.generation) {
        this.status.lastError = errorMessage(err);
      }
    }
  }

  private async processExternalFileChange(filename: string, gen: number): Promise<boolean> {
    if (gen !== this.generation || !this.status.enabled || !this.status.dir) return false;
    if (!filename.toLowerCase().endsWith('.md')) return false;

    const leavesDir = path.join(this.status.dir, 'leaves');
    const filePath = resolveSafeChild(leavesDir, filename);
    if (!filePath) return false;

    let raw: string;
    try {
      const stat = await fsp.lstat(filePath);
      if (!stat.isFile() || stat.size > MAX_EXTERNAL_FILE_BYTES) return false;
      raw = await fsp.readFile(filePath, 'utf8');
    } catch {
      return false;
    }

    if (gen !== this.generation || !this.status.enabled) return false;

    const fileKey = normalizeFsKey(filePath);
    const hash = sha256(raw);
    if (this.lastWrittenHash.get(fileKey) === hash) {
      return false;
    }

    const { cureId, body } = parseMirrorMarkdown(raw);
    if (!cureId) return false;

    try {
      const pool = this.deps.getPool();
      const rows = await pool.queryOnWriter<{
        id: string;
        content_md: string;
        deleted_at_hlc: string | null;
      }>('SELECT id, content_md, deleted_at_hlc FROM leaves WHERE id = ?', [cureId]);

      if (gen !== this.generation || !this.status.enabled) return false;

      const existing = rows[0];
      if (!existing || existing.deleted_at_hlc !== null) {
        return false;
      }

      if (existing.content_md.replace(/\r\n?/g, '\n').trim() === body.trim()) {
        this.lastWrittenHash.set(fileKey, hash);
        return false;
      }

      const title = extractTitleFromMarkdown(body);
      const plainText = markdownToPlainText(body);
      const updatedAt = Date.now();

      const nextHlc = async (): Promise<string> => {
        if (this.deps.tickHlc) return this.deps.tickHlc();
        if (!this.fallbackClock) {
          const meta = await pool.queryOnWriter<{ value: string }>(
            "SELECT value FROM vault_meta WHERE key = 'device_id'"
          );
          this.fallbackClock = new HlcClock(meta[0]?.value || 'mirror');
        }
        const maxRows = await pool.queryOnWriter<{ max_hlc: string | null }>(
          'SELECT MAX(hlc) AS max_hlc FROM field_clocks'
        );
        if (maxRows[0]?.max_hlc) this.fallbackClock.receive(maxRows[0].max_hlc);
        return this.fallbackClock.tick();
      };

      const { snapshot, updates } = await loadLeafYjsChunksInDb(pool, cureId);
      const yjsDelta = Buffer.from(buildMarkdownYjsUpdate(updates, body, { snapshot }));
      const yjsOpId = crypto.randomUUID();
      const yjsHlc = await nextHlc();

      const stmts: Array<{ sql: string; params: unknown[] }> = [
        {
          sql: 'UPDATE leaves SET title = ?, plain_text = ?, content_md = ?, updated_at = ? WHERE id = ? AND deleted_at_hlc IS NULL',
          params: [title, plainText, body, updatedAt, cureId]
        },
        {
          sql: 'INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          params: [cureId, yjsDelta, yjsOpId, updatedAt]
        },
        {
          sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
                VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`,
          params: [yjsOpId, yjsHlc, cureId, yjsDelta, updatedAt]
        },
        ...buildUpsertSearchFtsStmts(cureId, title, plainText)
      ];

      const fields: ReadonlyArray<[string, unknown]> = [
        ['title', title],
        ['plainText', plainText],
        ['contentMd', body],
        ['updatedAt', updatedAt]
      ];
      for (const [field, value] of fields) {
        const hlc = await nextHlc();
        stmts.push({
          sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES ('leaf', ?, ?, ?)
                ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
                  WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
          params: [cureId, field, hlc]
        });
        stmts.push({
          sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
                VALUES (?, ?, 'leaf', ?, 'field', 'none', ?, ?)`,
          params: [
            crypto.randomUUID(),
            hlc,
            cureId,
            Buffer.from(JSON.stringify({ field, value }), 'utf8'),
            updatedAt
          ]
        });
      }

      await pool.execute(stmts);
      if (gen === this.generation) {
        this.lastWrittenHash.set(fileKey, hash);
        this.status.lastError = null;
      }
      return true;
    } catch (err) {
      if (gen === this.generation) {
        this.status.lastError = errorMessage(err);
      }
      return false;
    }
  }
}
