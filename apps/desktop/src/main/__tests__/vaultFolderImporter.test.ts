import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { isSubDeskPortalWidgetData } from '@cure/core';
import { DB_MIGRATIONS } from '../db/migrations';
import {
  createDirectSqliteImportExecutor,
  importMarkdownFolderToVault,
  parseNoteFrontmatter
} from '../vaultFolderImporter';
import { reconcileYjsUpdatesToMarkdown } from '../yjsReconcile';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'cure-folder-import-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openFreshTestVaultDb(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  for (const mig of DB_MIGRATIONS) {
    for (const stmt of mig.statements) db.exec(stmt);
    db.exec(`PRAGMA user_version = ${mig.version}`);
  }
  return db;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('Nested Markdown Vault Folder Importer (v0.5.0)', { timeout: 25_000 }, () => {
  it('parses YAML frontmatter title, hierarchical #父/子 tags, and aliases across inline and list forms', () => {
    const parsed = parseNoteFrontmatter(
      '\uFEFF---\r\ntitle: "空间记忆与检索效率"\r\ntags:\r\n  - #认知科学/空间记忆\r\n  - 实证研究\r\naliases: [空间记忆笔记, "Spatial Note"]\r\n---\r\n\r\n正文第一段 #论文/精读\r\n'
    );
    expect(parsed.title).toBe('空间记忆与检索效率');
    expect(parsed.tags).toEqual(['认知科学/空间记忆', '实证研究']);
    expect(parsed.aliases).toEqual(['空间记忆笔记', 'Spatial Note']);
    expect(parsed.body).toBe('正文第一段 #论文/精读');
  });

  it('imports nested folders in Folio mode with SHA-256 CAS deduplication, cure-blob:// rewriting, PDF source_fts, wikilink reference threads, Yjs updates, and non-overlapping coordinates', async () => {
    const root = makeTempDir();
    const srcFolder = path.join(root, '知识归档样本');
    const subTheory = path.join(srcFolder, '01-理论框架');
    const subExp = path.join(srcFolder, '02-实验记录');
    const assetsDir = path.join(srcFolder, 'assets');
    const hiddenDir = path.join(srcFolder, '.git');
    fs.mkdirSync(subTheory, { recursive: true });
    fs.mkdirSync(subExp, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(hiddenDir, { recursive: true });

    // Hidden dot-folder file must be ignored
    fs.writeFileSync(path.join(hiddenDir, 'ignored.md'), '# Should Not Import', 'utf8');

    // Shared PNG binary referenced from TWO different notes (verifies CAS SHA-256 deduplication!)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...crypto.randomBytes(512)]);
    const pngSha = crypto.createHash('sha256').update(pngBytes).digest('hex');
    fs.writeFileSync(path.join(assetsDir, 'arch-diagram.png'), pngBytes);

    // Local PDF attachment -> must become CAS blob + PDF `sources` row + `source_fts` row
    const pdfBytes = Buffer.from('%PDF-1.7\n双栏文献测试样本\n%%EOF\n', 'utf8');
    const pdfSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
    fs.writeFileSync(path.join(assetsDir, 'spatial-cognition-2026.pdf'), pdfBytes);

    // Note 1: YAML frontmatter + wikilink embed `![[arch-diagram.png|系统拓扑图]]` + wikilink to Note 2's alias
    fs.writeFileSync(
      path.join(subTheory, '卡片布局模型.md'),
      `---
title: 卡片空间拓扑模型
tags:
  - 交互/空间白板
  - #核心理论
aliases:
  - 拓扑模型
---

本文讨论二维白板排布与 [[双盲实验对照组#统计显著性]] 的因果联系。

![[arch-diagram.png|系统拓扑图]]
`,
      'utf8'
    );

    // Note 2: Relative Markdown links to BOTH the same PNG (dedup!) and the PDF paper + inline `#实验/2026` tag
    fs.writeFileSync(
      path.join(subExp, '实验A记录.md'),
      `---
aliases: [双盲实验对照组]
---
# 双盲对照实验 A

原始测量报告参见 [核心参考文献](../assets/spatial-cognition-2026.pdf)，复用配图 ![复用架构图](../assets/arch-diagram.png)。

结论支持 [[拓扑模型]]，标记 #实验/2026 与颜色常量 \`#ff00aa\`（十六进制色值不应误判为标签）。
`,
      'utf8'
    );

    // Best-effort symlink escape attempt outside root folder (must be skipped if OS permits creation)
    const secretOutside = path.join(root, 'outside-secret.md');
    fs.writeFileSync(secretOutside, '# Secret Outside File', 'utf8');
    try {
      fs.symlinkSync(secretOutside, path.join(srcFolder, 'escaped-link.md'));
    } catch {
      // Windows without Developer Mode blocks symlink creation; safe either way
    }

    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    const dbPath = path.join(vaultDir, 'cure.db');
    const db = openFreshTestVaultDb(dbPath);

    try {
      const res = await importMarkdownFolderToVault({
        folderPath: srcFolder,
        db: createDirectSqliteImportExecutor(db),
        blobsDir,
        subfolderMode: 'folios'
      });

      expect(res.rootDeskTitle).toBe('知识归档样本');
      expect(res.importedLeaves).toBe(2);
      expect(res.createdDesks).toBe(1);
      expect(res.createdFolios).toBe(2);
      expect(res.importedBlobs).toBe(2); // PNG deduplicated to 1 CAS entry + 1 PDF = 2 blobs total!
      expect(res.importedPdfSources).toBe(1);
      expect(res.createdThreads).toBe(2); // Note 1 -> Note 2 (via alias) and Note 2 -> Note 1 (via alias)

      // Verify CAS files on disk match exact SHA-256 digests
      expect(fs.readFileSync(path.join(blobsDir, pngSha))).toEqual(pngBytes);
      expect(fs.readFileSync(path.join(blobsDir, pdfSha))).toEqual(pdfBytes);

      // Verify leaves, rewritten cure-blob:// links, hierarchical tags, and linked PDF source_id
      const leaves = db
        .prepare('SELECT id, title, content_md, tags_json, source_id FROM leaves ORDER BY title ASC')
        .all() as Array<{ id: string; title: string; content_md: string; tags_json: string; source_id: string | null }>;
      expect(leaves).toHaveLength(2);

      const expLeaf = leaves.find((l) => l.title === '双盲对照实验 A')!;
      const theoryLeaf = leaves.find((l) => l.title === '卡片空间拓扑模型')!;

      expect(theoryLeaf.content_md).toContain(`![系统拓扑图](cure-blob://vault/${pngSha})`);
      expect(JSON.parse(theoryLeaf.tags_json)).toEqual(['交互/空间白板', '核心理论']);

      expect(expLeaf.content_md).toContain(`[核心参考文献](cure-blob://vault/${pdfSha})`);
      expect(expLeaf.content_md).toContain(`![复用架构图](cure-blob://vault/${pngSha})`);
      expect(JSON.parse(expLeaf.tags_json)).toEqual(['实验/2026']);
      expect(expLeaf.source_id).toMatch(/^src-/);

      // Verify every imported leaf has a causally consistent Yjs document in `yjs_updates` AND `sync_outbox`
      for (const l of leaves) {
        const yjsRows = db
          .prepare('SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC')
          .all(l.id) as Array<{ update_blob: Uint8Array }>;
        expect(yjsRows).toHaveLength(1);
        const hydrated = reconcileYjsUpdatesToMarkdown(yjsRows.map((r) => new Uint8Array(r.update_blob)));
        expect(hydrated?.contentMd).toBe(l.content_md);
      }

      const yjsOutboxCount = (
        db.prepare("SELECT COUNT(*) AS c FROM sync_outbox WHERE kind = 'yjs_update'").get() as { c: number }
      ).c;
      expect(yjsOutboxCount).toBe(2);

      // Verify FTS5 indexes (`search_fts` and `source_fts`) are populated
      const ftsHits = db.prepare('SELECT leaf_id FROM search_fts').all();
      expect(ftsHits).toHaveLength(2);
      const pdfSources = db
        .prepare("SELECT id, kind, title, blob_id FROM sources WHERE kind = 'pdf'")
        .all() as Array<{ id: string; kind: string; title: string; blob_id: string }>;
      expect(pdfSources).toEqual([
        {
          id: expLeaf.source_id!,
          kind: 'pdf',
          title: 'spatial-cognition-2026',
          blob_id: pdfSha
        }
      ]);
      const sourceFtsCount = (db.prepare('SELECT COUNT(*) AS c FROM source_fts').get() as { c: number }).c;
      expect(sourceFtsCount).toBe(1);

      // Verify non-overlapping placement layout coordinates
      const placements = db
        .prepare('SELECT id, folio_id, x, y, width FROM placements ORDER BY order_key ASC')
        .all() as Array<{ id: string; folio_id: string | null; x: number; y: number; width: number }>;
      expect(placements).toHaveLength(2);
      expect(placements[0]!.folio_id).not.toBeNull();
      expect(placements[1]!.folio_id).not.toBeNull();
      const sameSpot = placements[0]!.x === placements[1]!.x && placements[0]!.y === placements[1]!.y;
      expect(sameSpot).toBe(false);
    } finally {
      db.close();
    }
  });

  it('supports nested Sub-Desk portal hierarchy when subfolderMode is "subdesks"', async () => {
    const root = makeTempDir('cure-folder-subdesks-');
    const srcFolder = path.join(root, '多级课题库');
    const nestedDir = path.join(srcFolder, '第一章', '文献综述');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(srcFolder, '总纲.md'), '# 研究总纲\n\n顶层白板卡片。', 'utf8');
    fs.writeFileSync(path.join(nestedDir, '综述A.md'), '# 综述 A\n\n二级子白板卡片。', 'utf8');

    const vaultDir = path.join(root, 'vault');
    const db = openFreshTestVaultDb(path.join(vaultDir, 'cure.db'));
    try {
      const res = await importMarkdownFolderToVault({
        folderPath: srcFolder,
        db: createDirectSqliteImportExecutor(db),
        blobsDir: path.join(vaultDir, 'blobs'),
        rootDeskTitle: '博士课题总白板',
        subfolderMode: 'subdesks'
      });

      // Root desk + '第一章' child desk + '文献综述' grandchild desk = 3 desks, 2 portal leaves + 2 note leaves
      expect(res.createdDesks).toBe(3);
      expect(res.createdFolios).toBe(0);
      expect(res.importedLeaves).toBe(2);

      const portalLeaves = db
        .prepare("SELECT kind, title, widget_data_json FROM leaves WHERE kind = 'asset' ORDER BY title ASC")
        .all() as Array<{ kind: string; title: string; widget_data_json: string }>;
      expect(portalLeaves).toHaveLength(2);
      for (const pl of portalLeaves) {
        const parsedWidget = JSON.parse(pl.widget_data_json) as unknown;
        expect(isSubDeskPortalWidgetData(parsedWidget)).toBe(true);
      }
    } finally {
      db.close();
    }
  });
});
