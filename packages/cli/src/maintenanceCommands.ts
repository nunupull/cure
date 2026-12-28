/**
 * Headless `@cure/cli` maintenance & knowledge migration commands:
 * - `cure backup <out.curebak> [--db path]`
 * - `cure verify <file.curebak>`
 * - `cure export <deskIdOrTitle> --format md|html|docx|canvas|zip [--out file] [--db path]`
 * - `cure import <folder> [--title name] [--subfolders folios|subdesks] [--db path]`
 *
 * Reuses Desktop's verified `vaultBackup`, `manuscriptExport`, and `vaultFolderImporter` engines.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assembleManuscriptMarkdown,
  compileManuscriptCitations,
  expandMarkdownTransclusions,
  exportDeskToJsonCanvas,
  projectDeskToManuscript,
  sanitizeFilename,
  type Annotation,
  type BlobMeta,
  type CitationStyle,
  type Source
} from '@cure/core';
import { DB_MIGRATIONS } from '../../../apps/desktop/src/main/db/migrations.ts';
import {
  exportManuscriptDocx,
  exportManuscriptHtml,
  exportManuscriptMarkdownBundle
} from '../../../apps/desktop/src/main/manuscriptExport.ts';
import {
  createDirectSqliteGcExecutor,
  runOrphanBlobGc,
  type OrphanBlobGcResult
} from '../../../apps/desktop/src/main/orphanBlobGc.ts';
import {
  exportVaultBackupFile,
  inspectVaultBackupFile,
  isEncryptedVaultBackupFile,
  restoreVaultBackupFile
} from '../../../apps/desktop/src/main/vaultBackup.ts';
import {
  createDirectSqliteImportExecutor,
  importMarkdownFolderToVault,
  type ImportMarkdownFolderResult
} from '../../../apps/desktop/src/main/vaultFolderImporter.ts';
import { readCliPackageVersion } from './mcp.ts';
import { candidateUserDataDirs, discoverLiveBridge, loadDeskBundleFromSqlite } from './sqliteAdapter.ts';

export type CliExportFormat = 'md' | 'html' | 'docx' | 'canvas' | 'zip';

export function maxSupportedSqliteVersion(): number {
  return DB_MIGRATIONS.reduce((mx, m) => Math.max(mx, m.version), 0);
}

export function assertSupportedSqliteVersion(db: DatabaseSync, label = 'CLI'): number {
  const verRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const currentVer = Number(verRow?.user_version ?? 0);
  const maxSupported = maxSupportedSqliteVersion();
  if (currentVer > maxSupported) {
    try { db.close(); } catch {}
    throw new Error(`数据库版本 (v${currentVer}) 高于当前 ${label} 支持版本 (v${maxSupported})，为保护本地数据未执行操作，请升级 Cure`);
  }
  return currentVer;
}

function reconcileCliFtsMapIfDrifted(db: DatabaseSync): void {
  const hasMap = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'search_fts_map'").get();
  const hasFts = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'search_fts'").get();
  if (!hasMap || !hasFts) return;
  const ftsCnt = Number(((db.prepare('SELECT COUNT(*) AS c FROM search_fts').get() as { c?: number }) ?? {}).c ?? 0);
  const mapCnt = Number(((db.prepare('SELECT COUNT(*) AS c FROM search_fts_map').get() as { c?: number }) ?? {}).c ?? 0);
  if (ftsCnt === mapCnt) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      DELETE FROM search_fts
        WHERE leaf_id IS NULL
           OR CAST(leaf_id AS TEXT) = ''
           OR CAST(leaf_id AS TEXT) NOT IN (SELECT id FROM leaves WHERE deleted_at_hlc IS NULL)
           OR rowid NOT IN (SELECT MAX(rowid) FROM search_fts GROUP BY leaf_id);
      DELETE FROM search_fts_map;
      INSERT OR REPLACE INTO search_fts_map(leaf_id, fts_rowid)
        SELECT CAST(leaf_id AS TEXT), rowid FROM search_fts;
    `);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function ensureCliSqliteSchema(dbPath: string): DatabaseSync {
  const resolved = path.resolve(dbPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const existedBefore = fs.existsSync(resolved);
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const currentVer = assertSupportedSqliteVersion(db, 'CLI');
  const pending = DB_MIGRATIONS.filter((m) => m.version > currentVer);
  if (pending.length > 0) {
    const backupPath = `${resolved}.${Date.now()}.bak`;
    if (existedBefore && currentVer > 0) {
      if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
      db.prepare('VACUUM INTO ?').run(backupPath);
    }
    try {
      for (const mig of pending) {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const stmt of mig.statements) db.exec(stmt);
          db.exec(`PRAGMA user_version = ${mig.version}`);
          db.exec('COMMIT');
        } catch (inner) {
          db.exec('ROLLBACK');
          throw inner;
        }
      }
      if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
    } catch (err) {
      try { db.close(); } catch {}
      if (fs.existsSync(backupPath)) {
        fs.rmSync(`${resolved}-wal`, { force: true });
        fs.rmSync(`${resolved}-shm`, { force: true });
        fs.copyFileSync(backupPath, resolved);
        fs.rmSync(backupPath, { force: true });
      }
      throw err;
    }
  }
  reconcileCliFtsMapIfDrifted(db);
  return db;
}

export async function runCliBackup(params: {
  outPath: string;
  dbPath: string;
  appVersion?: string;
  passphrase?: string;
  pbkdf2Iterations?: number;
}) {
  const dbPath = path.resolve(params.dbPath);
  if (!fs.existsSync(dbPath)) {
    throw new Error(`未找到数据库文件：${dbPath}`);
  }
  const vaultDir = path.dirname(dbPath);
  const blobsDir = path.join(vaultDir, 'blobs');
  const historyDir = path.join(vaultDir, 'history');
  const outPath = path.resolve(params.outPath);

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  assertSupportedSqliteVersion(db, 'CLI');
  try {
    const { archiveBytes, manifest, encrypted } = await exportVaultBackupFile({
      db: {
        backupTo: async (destPath: string) => {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
          db.prepare('VACUUM INTO ?').run(destPath);
        }
      },
      blobsDir,
      historyDir,
      destPath: outPath,
      appVersion: params.appVersion ?? readCliPackageVersion(),
      passphrase: params.passphrase,
      pbkdf2Iterations: params.pbkdf2Iterations
    });
    return {
      ok: true as const,
      archivePath: outPath,
      archiveBytes,
      encrypted,
      appVersion: manifest.appVersion,
      schemaVersion: manifest.schemaVersion,
      counts: manifest.counts,
      blobsCount: manifest.blobs.length,
      historiesCount: manifest.histories?.length ?? 0
    };
  } finally {
    db.close();
  }
}

export async function runCliVerifyBackup(params: { archivePath: string; passphrase?: string }) {
  const archivePath = path.resolve(params.archivePath);
  const encrypted = isEncryptedVaultBackupFile(archivePath);
  const manifest = await inspectVaultBackupFile(archivePath, { passphrase: params.passphrase });
  return {
    ok: true as const,
    archivePath,
    encrypted,
    format: manifest.format,
    formatVersion: manifest.formatVersion,
    appVersion: manifest.appVersion,
    schemaVersion: manifest.schemaVersion,
    counts: manifest.counts,
    blobsCount: manifest.blobs.length,
    historiesCount: manifest.histories?.length ?? 0
  };
}

function normalizePathForCompare(p: string): string {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

export async function runCliRestoreBackup(params: {
  archivePath: string;
  dbPath: string;
  passphrase?: string;
  skipLiveBridgeCheck?: boolean;
}) {
  const archivePath = path.resolve(params.archivePath);
  const resolvedDbPath = path.resolve(params.dbPath);
  const vaultDir = path.dirname(resolvedDbPath);
  const targetDbFileName = path.basename(resolvedDbPath) || 'cure.db';

  if (targetDbFileName.toLowerCase() !== 'cure.db' && fs.existsSync(path.join(vaultDir, 'cure.db'))) {
    throw new Error(
      `目标目录 ${vaultDir} 已存在独立的 cure.db 文库；为防止附件与历史目录互相覆盖，请为 --db 指定独立的空文库目录（例如 <新目录>/cure.db）`
    );
  }

  const matchedUserDataDir = candidateUserDataDirs().find(
    (uDir) => normalizePathForCompare(path.join(uDir, 'vault', 'cure.db')) === normalizePathForCompare(resolvedDbPath)
  );
  if (matchedUserDataDir && !params.skipLiveBridgeCheck) {
    const liveBridge = await discoverLiveBridge();
    if (liveBridge) {
      throw new Error('检测到 Cure 桌面端正在运行，请先退出桌面端再恢复当前活动文库');
    }
  }

  if (fs.existsSync(resolvedDbPath)) {
    const lockProbe = new DatabaseSync(resolvedDbPath);
    try {
      lockProbe.exec('PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE; ROLLBACK;');
    } catch {
      throw new Error(`目标数据库正在被其他进程占用，请先关闭占用程序后再恢复：${resolvedDbPath}`);
    } finally {
      try { lockProbe.close(); } catch {}
    }
  }

  const encrypted = isEncryptedVaultBackupFile(archivePath);
  const manifest = await restoreVaultBackupFile({
    archivePath,
    vaultDir,
    targetDbFileName,
    passphrase: params.passphrase,
    stopLiveServices: async () => {
      const parentDir = matchedUserDataDir ?? (path.basename(vaultDir).toLowerCase() === 'vault' ? path.dirname(vaultDir) : null);
      if (parentDir && targetDbFileName.toLowerCase() === 'cure.db') {
        const sessionFile = path.join(parentDir, 'cure-sync-session.bin');
        if (fs.existsSync(sessionFile)) fs.rmSync(sessionFile, { force: true });
      }
    },
    reopenLiveServices: async () => {
      const checkDb = ensureCliSqliteSchema(resolvedDbPath);
      try {
        checkDb.prepare("INSERT OR IGNORE INTO vault_meta(key, value) VALUES ('vault_id', ?)").run(crypto.randomUUID());
        checkDb.prepare("INSERT OR IGNORE INTO vault_meta(key, value) VALUES ('device_id', ?)").run(crypto.randomUUID());
        checkDb.prepare("INSERT OR IGNORE INTO vault_meta(key, value) VALUES ('encryption_mode', 'none')").run();
        checkDb.prepare("INSERT OR IGNORE INTO vault_meta(key, value) VALUES ('last_pulled_seq', '0')").run();
        checkDb.prepare("INSERT OR IGNORE INTO vault_meta(key, value) VALUES ('sync_enabled', '0')").run();
        try { checkDb.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
      } finally {
        checkDb.close();
      }
    }
  });
  return {
    ok: true as const,
    archivePath,
    dbPath: resolvedDbPath,
    vaultDir,
    encrypted,
    appVersion: manifest.appVersion,
    schemaVersion: manifest.schemaVersion,
    counts: manifest.counts,
    blobsCount: manifest.blobs.length,
    historiesCount: manifest.histories?.length ?? 0
  };
}

export async function runCliExportDesk(params: {
  deskIdOrTitle: string;
  format: CliExportFormat;
  outPath?: string;
  dbPath: string;
  citationStyle?: CitationStyle;
}) {
  const dbPath = path.resolve(params.dbPath);
  if (!fs.existsSync(dbPath)) throw new Error(`未找到数据库文件：${dbPath}`);
  const vaultDir = path.dirname(dbPath);
  const blobsDir = path.join(vaultDir, 'blobs');

  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000;');
  assertSupportedSqliteVersion(db, 'CLI');
  const hasTable = (name: string) =>
    Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  try {
    const bundle = loadDeskBundleFromSqlite(db, params.deskIdOrTitle);
    const proj = projectDeskToManuscript(bundle);

    const sources: Source[] = hasTable('sources')
      ? (db.prepare('SELECT * FROM sources WHERE deleted_at_hlc IS NULL').all() as Record<string, unknown>[]).map((r) => ({
      id: String(r.id),
      kind: (r.kind === 'pdf' || r.kind === 'web' || r.kind === 'markdown' ? r.kind : 'markdown') as Source['kind'],
      title: String(r.title),
      url: r.url ? String(r.url) : null,
      blobId: r.blob_id ? String(r.blob_id) : null,
      contentMd: String(r.content_md ?? ''),
      contentHtml: String(r.content_html ?? ''),
      excerpt: String(r.excerpt ?? ''),
      pageCount: Number(r.page_count ?? 0),
      author: String(r.author ?? ''),
      siteName: String(r.site_name ?? ''),
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
      deletedAtHlc: null
    }))
      : [];

    const annotations: Annotation[] = hasTable('annotations')
      ? (db.prepare('SELECT * FROM annotations WHERE deleted_at_hlc IS NULL').all() as Record<string, unknown>[]).map((r) => {
      const rot = Number(r.rotation ?? 0);
      return {
        id: String(r.id),
        sourceId: String(r.source_id),
        kind: (r.kind === 'pdf_area' || r.kind === 'pdf_text' || r.kind === 'web_text' ? r.kind : 'pdf_text') as Annotation['kind'],
        page: Number(r.page ?? 0),
        rotation: (rot === 90 || rot === 180 || rot === 270 ? rot : 0) as Annotation['rotation'],
        rects: (() => { try { return JSON.parse(String(r.rects_json ?? '[]')); } catch { return []; } })(),
        quote: String(r.quote ?? ''),
        note: String(r.note ?? ''),
        color: (r.color ?? 'amber') as Annotation['color'],
        anchorPrefix: String(r.anchor_prefix ?? ''),
        anchorSuffix: String(r.anchor_suffix ?? ''),
        sortKey: String(r.sort_key ?? 'a0'),
        leafId: r.leaf_id ? String(r.leaf_id) : null,
        createdAt: Number(r.created_at ?? 0),
        updatedAt: Number(r.updated_at ?? 0),
        deletedAtHlc: null
      };
    })
      : [];

    const blobs: BlobMeta[] = (
      db.prepare('SELECT * FROM blobs').all() as Record<string, unknown>[]
    ).map((r) => ({
      blobId: String(r.blob_id),
      mime: String(r.mime ?? 'application/octet-stream'),
      size: Number(r.size ?? 0),
      filename: String(r.filename ?? r.blob_id),
      isUploaded: Number(r.is_uploaded) === 1,
      localPresent: Number(r.local_present) === 1,
      createdAt: Number(r.created_at ?? 0)
    }));

    const defaultName = sanitizeFilename(bundle.desk.title || 'manuscript', params.format, 100);
    const outPath = path.resolve(params.outPath ?? defaultName);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    const citationStyle: CitationStyle = params.citationStyle === 'apa7' ? 'apa7' : 'gbt7714';
    const exportInput = {
      title: bundle.desk.title,
      projection: proj,
      leaves: bundle.leavesById,
      citationStyle,
      sources,
      annotations,
      blobs,
      blobsDir
    };

    let bytes: Uint8Array;
    if (params.format === 'md') {
      const rawMd = assembleManuscriptMarkdown(proj, { asideStyle: 'footnotes' });
      const expandedMd = expandMarkdownTransclusions(rawMd, bundle.leavesById, { maxDepth: 3 });
      const compiled = compileManuscriptCitations([expandedMd], sources, citationStyle);
      const bibMd = compiled.formatBibliographyMarkdown();
      const finalMd = bibMd ? `${compiled.transformMarkdown(expandedMd)}\n\n${bibMd}\n` : compiled.transformMarkdown(expandedMd);
      bytes = Buffer.from(finalMd, 'utf8');
    } else if (params.format === 'canvas') {
      const canvas = exportDeskToJsonCanvas(bundle);
      bytes = Buffer.from(`${JSON.stringify(canvas, null, 2)}\n`, 'utf8');
    } else if (params.format === 'html') {
      bytes = Buffer.from(exportManuscriptHtml(exportInput), 'utf8');
    } else if (params.format === 'docx') {
      bytes = exportManuscriptDocx(exportInput);
    } else {
      bytes = exportManuscriptMarkdownBundle(exportInput);
    }

    fs.writeFileSync(outPath, bytes);
    return {
      ok: true as const,
      deskId: bundle.desk.id,
      title: bundle.desk.title,
      format: params.format,
      outPath,
      bytes: bytes.byteLength
    };
  } finally {
    db.close();
  }
}

export async function runCliImportFolder(params: {
  folderPath: string;
  dbPath: string;
  title?: string;
  subfolderMode?: 'folios' | 'subdesks';
}): Promise<{ ok: true; dbPath: string } & ImportMarkdownFolderResult> {
  const dbPath = path.resolve(params.dbPath);
  const vaultDir = path.dirname(dbPath);
  const blobsDir = path.join(vaultDir, 'blobs');
  const db = ensureCliSqliteSchema(dbPath);
  try {
    const res = await importMarkdownFolderToVault({
      folderPath: params.folderPath,
      db: createDirectSqliteImportExecutor(db),
      blobsDir,
      rootDeskTitle: params.title,
      subfolderMode: params.subfolderMode
    });
    return { ok: true, dbPath, ...res };
  } finally {
    db.close();
  }
}

export async function runCliGarbageCollectBlobs(params: {
  dbPath: string;
  apply?: boolean;
}): Promise<{ ok: true; dbPath: string } & OrphanBlobGcResult> {
  const dbPath = path.resolve(params.dbPath);
  if (!fs.existsSync(dbPath)) {
    throw new Error(`未找到数据库文件：${dbPath}`);
  }
  const vaultDir = path.dirname(dbPath);
  const blobsDir = path.join(vaultDir, 'blobs');
  const historyDir = path.join(vaultDir, 'history');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  assertSupportedSqliteVersion(db, 'CLI');
  try {
    const res = await runOrphanBlobGc({
      db: createDirectSqliteGcExecutor(db),
      blobsDir,
      historyDir,
      dryRun: !params.apply
    });
    return { ok: true, dbPath, ...res };
  } finally {
    db.close();
  }
}
