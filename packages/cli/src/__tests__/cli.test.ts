import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSubDeskPortalWidgetData, createAcademicYjsCodec } from '@cure/core';
import { recordLeafRevision } from '../../../../apps/desktop/src/main/leafHistory.ts';
import {
  ensureCliSqliteSchema,
  runCliBackup,
  runCliExportDesk,
  runCliGarbageCollectBlobs,
  runCliImportFolder,
  runCliRestoreBackup,
  runCliVerifyBackup
} from '../maintenanceCommands.ts';

const academicYjs = createAcademicYjsCodec(Y);
const buildMarkdownYjsUpdate = (existing: ReadonlyArray<Uint8Array>, md: string) =>
  academicYjs.buildMarkdownYjsUpdate(existing, md);
const reconcileYjsUpdatesToMarkdown = (updates: ReadonlyArray<Uint8Array>) =>
  academicYjs.reconcileYjsUpdatesToMarkdown(updates);
import { handleMcpMessage, readCliPackageVersion } from '../mcp.ts';
import { createHeadlessSqliteAdapter } from '../sqliteAdapter.ts';

const tempDirs: string[] = [];

function createTempDir(prefix = 'cure-cli-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('@cure/cli & MCP headless reliability, Yjs split-brain prevention, and maintenance commands (v0.5.0)', { timeout: 25_000 }, () => {
  it('appends causal Yjs updates + sync_outbox yjs_update ops on headless createLeaf/updateLeaf so Desktop never reverts CLI/MCP edits, and preserves asset/widget kinds', async () => {
    const root = createTempDir();
    const vaultDir = path.join(root, 'vault');
    const dbPath = path.join(vaultDir, 'cure.db');

    // Seed a board + an existing Desktop card with 2 prior TipTap Yjs updates + an `asset` Sub-Desk portal card
    const seedDb = ensureCliSqliteSchema(dbPath);
    const now = 1_736_100_000_000;
    const step1 = buildMarkdownYjsUpdate([], '## 桌面端原稿\n\n第一版段落。');
    const step2 = buildMarkdownYjsUpdate([step1], '## 桌面端原稿\n\n第一版段落。\n\n桌面端第二次补充。');
    const initialMd = reconcileYjsUpdatesToMarkdown([step1, step2])!.contentMd;
    const portalWidget = buildSubDeskPortalWidgetData({ targetDeskId: 'desk-child' });

    seedDb.exec('BEGIN IMMEDIATE');
    seedDb
      .prepare(
        `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
         VALUES ('desk-main', '主课题白板', 'spatial', NULL, '{"x":0,"y":0,"zoom":1}', ?, ?, NULL)`
      )
      .run(now, now);
    seedDb
      .prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
         VALUES ('leaf-desktop-1', '桌面端原稿', '桌面端原稿 第一版段落 桌面端第二次补充', ?, '["桌面"]', 'note', 'user', 'note', '', '{}', ?, ?, NULL)`
      )
      .run(initialMd, now, now);
    seedDb
      .prepare('INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)')
      .run('leaf-desktop-1', step1, 'op-yjs-1', now);
    seedDb
      .prepare('INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)')
      .run('leaf-desktop-1', step2, 'op-yjs-2', now + 1);
    seedDb
      .prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
         VALUES ('leaf-portal-1', '子白板入口', '子白板入口', '## 子白板入口', '[]', 'note', 'user', 'asset', '', ?, ?, ?, NULL)`
      )
      .run(JSON.stringify(portalWidget), now, now);
    seedDb
      .prepare(
        `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
         VALUES ('place-portal-1', 'desk-main', 'leaf-portal-1', NULL, 120, 120, 300, -1, 1, 0, 'default', 'body', 'a0', '', 0, 11, NULL)`
      )
      .run();
    seedDb.exec('COMMIT');
    seedDb.close();

    // Open headless CLI/MCP SQLite adapter while Desktop is closed
    const headless = createHeadlessSqliteAdapter(dbPath);
    let createdLeafId = '';
    try {
      // 1) Verify MCP `initialize` reports dynamic package.json version (never hardcoded 0.1.0)
      const cliPkg = JSON.parse(
        fs.readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8')
      ) as { version: string };
      expect(readCliPackageVersion()).toBe(cliPkg.version);
      const initResp = await handleMcpMessage(
        { jsonrpc: '2.0', id: 7, method: 'initialize' },
        async () => headless.adapter
      );
      expect(initResp?.result).toMatchObject({
        serverInfo: { name: 'cure-mcp', version: cliPkg.version }
      });

      // 2) Verify `kind: 'asset'` is faithfully preserved in `getLeaf` and `getDeskOverview`
      const portalLeaf = await headless.adapter.getLeaf('leaf-portal-1');
      expect(portalLeaf?.kind).toBe('asset');
      const overview = (await headless.adapter.getDeskOverview('desk-main')) as {
        placements: Array<{ leafId: string; kind: string }>;
      };
      expect(overview.placements.find((p) => p.leafId === 'leaf-portal-1')?.kind).toBe('asset');

      // 3) Headless updateLeaf on existing Desktop Yjs-backed card
      const updatedMd = '## 命令行离线修订稿\n\n通过无头 MCP 修订后的完整正文，含公式 $a^2+b^2=c^2$。';
      const updRes = await headless.adapter.updateLeaf({
        leafId: 'leaf-desktop-1',
        contentMd: updatedMd,
        tags: ['桌面', '命令行/修订']
      });
      expect(updRes).toEqual({ ok: true, leafId: 'leaf-desktop-1' });

      // 4) Headless createLeaf creating a brand-new AI card
      const created = await headless.adapter.createLeaf({
        deskId: 'desk-main',
        contentMd: '## 命令行新建卡片\n\n离线直写 SQLite 与因果 Yjs 更新流。',
        tags: ['自动化'],
        createdBy: 'ai'
      });
      createdLeafId = created.leafId;
    } finally {
      headless.close();
    }

    // Reopen SQLite and simulate Desktop `yjsReconcile` hydration on startup: ZERO split-brain!
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const desktopYjsRows = verifyDb
        .prepare('SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC')
        .all('leaf-desktop-1') as Array<{ update_blob: Uint8Array }>;
      expect(desktopYjsRows).toHaveLength(3); // 2 prior Desktop updates + 1 causal CLI delta!
      const reconciledExisting = reconcileYjsUpdatesToMarkdown(
        desktopYjsRows.map((r) => new Uint8Array(r.update_blob))
      );
      expect(reconciledExisting?.contentMd).toBe(
        '## 命令行离线修订稿\n\n通过无头 MCP 修订后的完整正文，含公式 $a^2+b^2=c^2$。'
      );

      const newYjsRows = verifyDb
        .prepare('SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC')
        .all(createdLeafId) as Array<{ update_blob: Uint8Array }>;
      expect(newYjsRows).toHaveLength(1);
      const reconciledNew = reconcileYjsUpdatesToMarkdown(
        newYjsRows.map((r) => new Uint8Array(r.update_blob))
      );
      expect(reconciledNew?.contentMd).toBe('## 命令行新建卡片\n\n离线直写 SQLite 与因果 Yjs 更新流。');

      const outboxYjs = verifyDb
        .prepare("SELECT entity_id FROM sync_outbox WHERE kind = 'yjs_update'")
        .all() as Array<{ entity_id: string }>;
      expect(outboxYjs.map((r) => r.entity_id).sort()).toEqual([createdLeafId, 'leaf-desktop-1'].sort());
    } finally {
      verifyDb.close();
    }
  }, 25_000);

  it('executes end-to-end cure import -> cure export (md, html, docx, canvas, zip) -> cure backup -> cure verify pipeline', async () => {
    const root = createTempDir('cure-cli-pipeline-');
    const importSrc = path.join(root, 'notes-corpus');
    fs.mkdirSync(path.join(importSrc, '方法论'), { recursive: true });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...crypto.randomBytes(128)]);
    fs.writeFileSync(path.join(importSrc, '方法论', 'plot.png'), pngBytes);
    fs.writeFileSync(
      path.join(importSrc, '方法论', '研究设计.md'),
      `---
title: 实验研究设计
tags: [实证/设计]
---

参见 [[数据分析结论]]，配图如下：

![实验曲线](plot.png)
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(importSrc, '数据分析结论.md'),
      '# 数据分析结论\n\n| 指标 | 数值 |\n| --- | --- |\n| P50 | 4.2ms |\n',
      'utf8'
    );

    const vaultDir = path.join(root, 'vault');
    const dbPath = path.join(vaultDir, 'cure.db');

    // 1) `cure import`
    const imported = await runCliImportFolder({
      folderPath: importSrc,
      dbPath,
      title: '论文实证白板',
      subfolderMode: 'folios'
    });
    expect(imported.ok).toBe(true);
    expect(imported.importedLeaves).toBe(2);
    expect(imported.importedBlobs).toBe(1);
    expect(imported.createdFolios).toBe(1);

    // Record a card history revision so `.curebak` backup includes `vault/history/*.jsonl`
    await recordLeafRevision({
      vaultDir,
      leafId: 'leaf-cli-rev-check',
      title: '历史快照校验',
      contentMd: '## 历史快照校验\n\n用于验证 CLI backup/verify historiesCount。'
    });

    // 2) `cure export` across all 5 supported offline formats
    const outDir = path.join(root, 'exports');
    const mdRes = await runCliExportDesk({
      deskIdOrTitle: '论文实证白板',
      format: 'md',
      outPath: path.join(outDir, 'out.md'),
      dbPath
    });
    expect(fs.readFileSync(mdRes.outPath, 'utf8')).toContain('数据分析结论');

    const htmlRes = await runCliExportDesk({
      deskIdOrTitle: imported.rootDeskId,
      format: 'html',
      outPath: path.join(outDir, 'out.html'),
      dbPath
    });
    expect(fs.readFileSync(htmlRes.outPath, 'utf8')).toContain('<!DOCTYPE html>');

    const docxRes = await runCliExportDesk({
      deskIdOrTitle: imported.rootDeskId,
      format: 'docx',
      outPath: path.join(outDir, 'out.docx'),
      dbPath
    });
    const docxHead = fs.readFileSync(docxRes.outPath).subarray(0, 4);
    expect([...docxHead]).toEqual([0x50, 0x4b, 0x03, 0x04]);

    const canvasRes = await runCliExportDesk({
      deskIdOrTitle: imported.rootDeskId,
      format: 'canvas',
      outPath: path.join(outDir, 'out.canvas'),
      dbPath
    });
    const parsedCanvas = JSON.parse(fs.readFileSync(canvasRes.outPath, 'utf8')) as { nodes: unknown[] };
    expect(parsedCanvas.nodes.length).toBeGreaterThanOrEqual(3); // 1 folio group + 2 text cards

    const zipRes = await runCliExportDesk({
      deskIdOrTitle: imported.rootDeskId,
      format: 'zip',
      outPath: path.join(outDir, 'out.zip'),
      dbPath
    });
    const zipHead = fs.readFileSync(zipRes.outPath).subarray(0, 4);
    expect([...zipHead]).toEqual([0x50, 0x4b, 0x03, 0x04]);

    // 3) `cure backup` & `cure verify`
    const bakPath = path.join(root, 'cli-vault.curebak');
    const backedUp = await runCliBackup({ outPath: bakPath, dbPath });
    expect(backedUp.ok).toBe(true);
    expect(backedUp.blobsCount).toBe(1);
    expect(backedUp.historiesCount).toBe(1);

    const verified = await runCliVerifyBackup({ archivePath: bakPath });
    expect(verified.ok).toBe(true);
    expect(verified.counts.leaves).toBe(2);
    expect(verified.blobsCount).toBe(1);
    expect(verified.historiesCount).toBe(1);

    // Corrupting bytes in the archive must make `cure verify` fail closed
    const corruptedPath = path.join(root, 'corrupted.curebak');
    const rawBak = Buffer.from(fs.readFileSync(bakPath));
    rawBak[Math.floor(rawBak.length / 2)]! ^= 0xff;
    fs.writeFileSync(corruptedPath, rawBak);
    await expect(runCliVerifyBackup({ archivePath: corruptedPath })).rejects.toThrow();

    // 4) `cure gc` (dryRun -> --apply) reclaims unreferenced orphan CAS blob while keeping imported plot.png
    const orphanBytes = Buffer.from('unreferenced-cli-orphan-blob');
    const orphanSha = crypto.createHash('sha256').update(orphanBytes).digest('hex');
    const orphanDiskPath = path.join(vaultDir, 'blobs', orphanSha);
    fs.writeFileSync(orphanDiskPath, orphanBytes);

    const gcPreview = await runCliGarbageCollectBlobs({ dbPath, apply: false });
    expect(gcPreview.dryRun).toBe(true);
    expect(gcPreview.orphanCount).toBe(1);
    expect(gcPreview.deletedCount).toBe(0);
    expect(fs.existsSync(orphanDiskPath)).toBe(true);

    const gcApplied = await runCliGarbageCollectBlobs({ dbPath, apply: true });
    expect(gcApplied.dryRun).toBe(false);
    expect(gcApplied.deletedCount).toBe(1);
    expect(fs.existsSync(orphanDiskPath)).toBe(false);
    expect(fs.readdirSync(path.join(vaultDir, 'blobs'))).toHaveLength(1); // live plot.png kept!

    // 5) v0.7.0 encrypted `cure backup --passphrase` -> `cure verify` -> `cure restore` into fresh vault dir
    const encBakPath = path.join(root, 'cli-encrypted.curebak');
    const encBackedUp = await runCliBackup({
      outPath: encBakPath,
      dbPath,
      passphrase: 'cli-encrypted-passphrase-2026',
      pbkdf2Iterations: 15_000
    });
    expect(encBackedUp.ok).toBe(true);
    expect(encBackedUp.encrypted).toBe(true);

    await expect(runCliVerifyBackup({ archivePath: encBakPath })).rejects.toThrow(/口令/);
    await expect(
      runCliVerifyBackup({ archivePath: encBakPath, passphrase: 'wrong-cli-passphrase' })
    ).rejects.toThrow(/口令不正确|篡改/);

    const encVerified = await runCliVerifyBackup({
      archivePath: encBakPath,
      passphrase: 'cli-encrypted-passphrase-2026'
    });
    expect(encVerified.encrypted).toBe(true);
    expect(encVerified.counts.leaves).toBe(2);

    const restoredVaultDir = path.join(root, 'restored-cli-vault');
    const restoredDbPath = path.join(restoredVaultDir, 'cure.db');
    const restoredRes = await runCliRestoreBackup({
      archivePath: encBakPath,
      dbPath: restoredDbPath,
      passphrase: 'cli-encrypted-passphrase-2026'
    });
    expect(restoredRes.ok).toBe(true);
    expect(restoredRes.encrypted).toBe(true);
    expect(restoredRes.counts.leaves).toBe(2);
    expect(restoredRes.blobsCount).toBe(1);
    expect(restoredRes.historiesCount).toBe(1);
    expect(fs.existsSync(path.join(restoredVaultDir, 'history', 'leaf-cli-rev-check.jsonl'))).toBe(true);
  }, 25_000);
});
