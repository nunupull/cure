import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HlcClock,
  createAcademicYjsCodec,
  embedBibMetaInHtml,
  extractSourceBibMeta,
  parseBibTeX
} from '@cure/core';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import { listLeafRevisions, recordLeafRevision } from '../leafHistory';
import { loadMobileSnapshot } from '../mobileBridgeQueries';
import { createMobileBridgeStore } from '../mobileBridgeStore';
import { deleteOrphanBlobs, scanOrphanVaultBlobs } from '../orphanBlobGc';
import { YJS_SNAPSHOT_COMPACT_THRESHOLD, applyRemoteOpsInDb } from '../syncRepository';
import { loadDeskSlice, loadVaultSnapshot } from '../vaultRepository';

const academicYjs = createAcademicYjsCodec(Y);
const tempDirs: string[] = [];

function createTempDir(prefix = 'cure-v060-sync-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function toSqlParams(params?: unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v instanceof Uint8Array ? v : JSON.stringify(v);
  });
}

async function openInstrumentedDiskPool(dbPath: string) {
  let db: DatabaseSync | null = await openAndMigrateDatabase(dbPath, 'writer');
  const stmtCache = new Map<string, StatementSync>();
  let fieldClockRowsScanned = 0;

  const prep = (sql: string): StatementSync => {
    if (!db) throw new Error('DB closed');
    const hit = stmtCache.get(sql);
    if (hit) return hit;
    const compiled = db.prepare(sql);
    stmtCache.set(sql, compiled);
    return compiled;
  };

  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const rows = prep(sql)
      .all(...toSqlParams(params))
      .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
    if (/FROM\s+field_clocks/i.test(sql)) {
      fieldClockRowsScanned += rows.length;
    }
    return rows;
  };

  const pool = {
    query,
    queryOnWriter: query,
    run: async (sql: string, params: unknown[] = []) => {
      const info = prep(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      if (!db || statements.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) prep(s.sql).run(...toSqlParams(s.params));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    close: async () => {
      stmtCache.clear();
      if (db) {
        db.close();
        db = null;
      }
    }
  } as unknown as SqlitePool;

  return {
    pool,
    resetClockScanCounter: () => {
      fieldClockRowsScanned = 0;
    },
    getClockRowsScanned: () => fieldClockRowsScanned,
    close: () => pool.close()
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('v0.6.0 O(batch) field_clocks Hotpath, yjs_snapshots Compaction, Orphan Blob GC & LAN Parity', { timeout: 25_000 }, () => {
  it('queries O(batch) field_clocks rows via composite PK instead of scanning 15,000+ vault clocks on a 1-op wakeup', async () => {
    const root = createTempDir('cure-v060-clocks-bench-');
    const handle = await openInstrumentedDiskPool(path.join(root, 'cure.db'));
    try {
      // Seed 1,500 entities x 10 fields = 15,000 field_clocks rows in one transaction
      const seedStmts: Array<{ sql: string; params: unknown[] }> = [];
      for (let i = 1; i <= 1_500; i++) {
        const lid = `leaf-bench-${String(i).padStart(4, '0')}`;
        for (let f = 0; f < 10; f++) {
          seedStmts.push({
            sql: 'INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)',
            params: ['leaf', lid, `field_${f}`, '0000000001000:0001:seed-dev']
          });
        }
      }
      await handle.pool.execute(seedStmts);

      const clock = new HlcClock('desktop-bench');
      handle.resetClockScanCounter();

      const t0 = performance.now();
      const res = await applyRemoteOpsInDb(handle.pool, clock, [
        {
          clientOpId: 'op-wakeup-single-1',
          hlc: '0000000002000:0001:phone-dev',
          entityType: 'leaf',
          entityId: 'leaf-bench-0750',
          kind: 'field',
          payload: Buffer.from(JSON.stringify({ field: 'title', value: '毫秒级增量唤醒' }), 'utf8').toString('base64')
        }
      ]);
      const elapsedMs = performance.now() - t0;

      expect(res.applied).toBe(1);
      // Must read ONLY the 10 field_clocks rows belonging to `leaf-bench-0750` (NOT 15,000 rows!)
      expect(handle.getClockRowsScanned()).toBe(10);
      expect(elapsedMs).toBeLessThan(80);
    } finally {
      await handle.close();
    }
  });

  it('auto-compacts >64 yjs_updates rows into yjs_snapshots while preserving academic tables, math, images, callouts & transclusions across loadVaultSnapshot and loadDeskSlice', async () => {
    const root = createTempDir('cure-v060-yjs-compact-');
    const handle = await openInstrumentedDiskPool(path.join(root, 'cure.db'));
    try {
      const now = Date.now();
      await handle.pool.execute([
        {
          sql: `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
                VALUES ('desk-1', '学术压缩测试板', 'spatial', NULL, '{"x":0,"y":0,"zoom":1}', ?, ?, NULL)`,
          params: [now, now]
        },
        {
          sql: `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
                VALUES ('leaf-acad-1', '初稿', '初稿', '## 初稿', ?, ?, NULL)`,
          params: [now, now]
        },
        {
          sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
                VALUES ('place-acad-1', 'desk-1', 'leaf-acad-1', NULL, 100, 100, 320, -1, 1, 0, 'default', 'body', 'a0', '', 0, 10, NULL)`,
          params: []
        }
      ]);

      const imgSha = 'a'.repeat(64);
      const totalSteps = YJS_SNAPSHOT_COMPACT_THRESHOLD + 5; // 69 > 64 -> triggers compaction!
      const priorUpdates: Uint8Array[] = [];
      const remoteOps = [];
      let finalAcademicMd = '';

      for (let step = 1; step <= totalSteps; step++) {
        finalAcademicMd =
          step < totalSteps
            ? `## 学术演进第 ${step} 版\n\n阶段记录 ${step}。`
            : `## 学术定稿第 ${step} 版\n\n行内公式 $E=mc^2$ 与文献 [@vaswani2017, p. 4]。\n\n| 模型 | 延迟 |\n| :--- | ---: |\n| 本地池 | 3.8ms |\n\n> [!IMPORTANT] 核心不变量\n> 压缩后零数据丢失。\n\n$$\n\\sum_{i=1}^{n} x_i\n$$\n\n![实验配图](cure-blob://vault/${imgSha})\n\n![[理论卡片#定理一]]`;
        const delta = academicYjs.buildMarkdownYjsUpdate(priorUpdates, finalAcademicMd);
        priorUpdates.push(delta);
        remoteOps.push({
          clientOpId: `op-yjs-compact-${String(step).padStart(4, '0')}`,
          hlc: `${String(10_000 + step).padStart(13, '0')}:0001:dev-1`,
          entityType: 'leaf',
          entityId: 'leaf-acad-1',
          kind: 'yjs_update',
          payload: Buffer.from(delta).toString('base64')
        });
      }

      const clock = new HlcClock('desktop-compact');
      await applyRemoteOpsInDb(handle.pool, clock, remoteOps);

      // 1) All 69 yjs_updates rows compacted into 1 yjs_snapshots row (`remaining updates === 0`)
      const remUpds = await handle.pool.query<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM yjs_updates WHERE leaf_id = 'leaf-acad-1'"
      );
      const snapCnt = await handle.pool.query<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM yjs_snapshots WHERE leaf_id = 'leaf-acad-1'"
      );
      expect(remUpds[0]?.cnt).toBe(0);
      expect(snapCnt[0]?.cnt).toBe(1);

      // 2) Reconciled `leaves.content_md` retains 100% of academic blocks (table, math, image, callout, transclusion, citation)
      const leafRows = await handle.pool.query<{ content_md: string }>(
        "SELECT content_md FROM leaves WHERE id = 'leaf-acad-1'"
      );
      const savedMd = leafRows[0]!.content_md;
      expect(savedMd).toContain('$E=mc^2$');
      expect(savedMd).toContain('[@vaswani2017, p. 4]');
      expect(savedMd).toContain('| 模型 | 延迟 |');
      expect(savedMd).toContain('[!IMPORTANT]');
      expect(savedMd).toContain(`cure-blob://vault/${imgSha}`);
      expect(savedMd).toContain('![[理论卡片#定理一]]');

      // 3) Append 1 post-compaction tail update and verify `loadVaultSnapshot` + `loadDeskSlice` hydrate `[snapshot, tail]` seamlessly
      const snapRow = await handle.pool.query<{ snapshot_blob: Uint8Array }>(
        "SELECT snapshot_blob FROM yjs_snapshots WHERE leaf_id = 'leaf-acad-1'"
      );
      const tailMd = `${savedMd}\n\n压缩后新增尾随段落。`;
      const tailDelta = academicYjs.buildMarkdownYjsUpdate([], tailMd, {
        snapshot: new Uint8Array(snapRow[0]!.snapshot_blob)
      });
      await applyRemoteOpsInDb(handle.pool, clock, [
        {
          clientOpId: 'op-yjs-tail-0070',
          hlc: '0000000020000:0001:dev-1',
          entityType: 'leaf',
          entityId: 'leaf-acad-1',
          kind: 'yjs_update',
          payload: Buffer.from(tailDelta).toString('base64')
        }
      ]);

      const fullSnap = await loadVaultSnapshot(handle.pool);
      const deskSlice = await loadDeskSlice(handle.pool, 'desk-1');
      for (const encoded of [fullSnap.yjsStates['leaf-acad-1']!, deskSlice.yjsStates['leaf-acad-1']!]) {
        const chunks = (JSON.parse(encoded) as string[]).map((b64) => new Uint8Array(Buffer.from(b64, 'base64')));
        expect(chunks).toHaveLength(2); // 1 snapshot + 1 tail update
        const hydrated = academicYjs.reconcileYjsUpdatesToMarkdown(chunks);
        expect(hydrated?.contentMd).toContain('压缩后新增尾随段落。');
        expect(hydrated?.contentMd).toContain('| 模型 | 延迟 |');
      }
    } finally {
      await handle.close();
    }
  });

  it('safely protects blobs referenced across live entities, 50-revision card history JSONL, and pending sync_outbox while reclaiming true orphans', async () => {
    const root = createTempDir('cure-v060-orphan-gc-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const handle = await openInstrumentedDiskPool(path.join(vaultDir, 'cure.db'));

    const writeFakeBlob = (seed: string): { id: string; bytes: number } => {
      const buf = Buffer.from(`cas-payload-${seed}-${'x'.repeat(256)}`, 'utf8');
      const id = crypto.createHash('sha256').update(buf).digest('hex');
      fs.writeFileSync(path.join(blobsDir, id), buf);
      return { id, bytes: buf.byteLength };
    };

    try {
      const now = Date.now();
      const bSource = writeFakeBlob('live-source-pdf');
      const bInline = writeFakeBlob('live-inline-img');
      const bAnn = writeFakeBlob('live-annotation-snip');
      const bHistory = writeFakeBlob('history-only-old-img');
      const bOutbox = writeFakeBlob('pending-outbox-only');
      const bOrphanDeleted = writeFakeBlob('soft-deleted-orphan-1');
      const bOrphanUnlinked = writeFakeBlob('untracked-disk-orphan-2');
      // Transient staging file MUST be ignored completely
      const tmpStagingPath = path.join(blobsDir, '.import-in-flight.tmp');
      fs.writeFileSync(tmpStagingPath, 'staging-bytes', 'utf8');

      for (const b of [bSource, bInline, bAnn, bHistory, bOutbox, bOrphanDeleted]) {
        await handle.pool.run(
          `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
           VALUES (?, 'application/octet-stream', ?, 'file.bin', 0, 1, ?)`,
          [b.id, b.bytes, now]
        );
      }

      await handle.pool.execute([
        {
          sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
                VALUES ('src-live', 'pdf', '在用文献', NULL, ?, '', '', '', 5, '', '', ?, ?, NULL)`,
          params: [bSource.id, now, now]
        },
        {
          sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
                VALUES ('src-deleted', 'pdf', '已删文献', NULL, ?, '', '', '', 5, '', '', ?, ?, '0000000009000:0001:dev')`,
          params: [bOrphanDeleted.id, now, now]
        },
        {
          sql: `INSERT INTO annotations(id, source_id, kind, page, rotation, rects_json, quote, note, color, anchor_prefix, anchor_suffix, sort_key, leaf_id, created_at, updated_at, deleted_at_hlc)
                VALUES ('ann-live', 'src-live', 'pdf_area', 1, 0, '[]', '', ?, 'amber', '', '', 'a0', NULL, ?, ?, NULL)`,
          params: [`![图表摘录](cure-blob://vault/${bAnn.id})`, now, now]
        },
        {
          sql: `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
                VALUES ('leaf-live', '当前卡片', '当前卡片', ?, ?, ?, NULL)`,
          params: [`## 当前卡片\n\n![](cure-blob://vault/${bInline.id})`, now, now]
        },
        {
          sql: `INSERT INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
                VALUES ('op-pending-blob-1', '0000000009500:0001:dev', 'leaf', 'leaf-remote', 'field', 'none', ?, ?)`,
          params: [
            Buffer.from(JSON.stringify({ field: 'contentMd', value: `![](cure-blob://vault/${bOutbox.id})` }), 'utf8'),
            now
          ]
        }
      ]);

      // Record a historical card revision referencing `bHistory.id` (even though live `leaf-live` no longer references it!)
      await recordLeafRevision({
        vaultDir,
        leafId: 'leaf-live',
        title: '历史版本含旧配图',
        contentMd: `## 历史版本含旧配图\n\n![历史旧图](cure-blob://vault/${bHistory.id})`
      });

      // 1) Dry-run preview MUST identify ONLY the 2 true orphans without deleting anything
      const preview = await scanOrphanVaultBlobs({ db: handle.pool, blobsDir });
      expect(preview.dryRun).toBe(true);
      expect(preview.orphanCount).toBe(2);
      expect(preview.orphans.map((o) => o.blobId).sort()).toEqual([bOrphanDeleted.id, bOrphanUnlinked.id].sort());
      expect(preview.reclaimableBytes).toBe(bOrphanDeleted.bytes + bOrphanUnlinked.bytes);
      expect(preview.deletedCount).toBe(0);
      expect(fs.existsSync(path.join(blobsDir, bOrphanDeleted.id))).toBe(true);

      // 2) Apply GC -> deletes ONLY the 2 true orphans from disk & `blobs` table; keeps all 5 protected blobs + `.tmp`
      const executed = await deleteOrphanBlobs({ db: handle.pool, blobsDir });
      expect(executed.dryRun).toBe(false);
      expect(executed.deletedCount).toBe(2);
      expect(executed.reclaimedBytes).toBe(bOrphanDeleted.bytes + bOrphanUnlinked.bytes);

      for (const kept of [bSource, bInline, bAnn, bHistory, bOutbox]) {
        expect(fs.existsSync(path.join(blobsDir, kept.id))).toBe(true);
      }
      expect(fs.existsSync(tmpStagingPath)).toBe(true);
      expect(fs.existsSync(path.join(blobsDir, bOrphanDeleted.id))).toBe(false);
      expect(fs.existsSync(path.join(blobsDir, bOrphanUnlinked.id))).toBe(false);

      const remBlobRows = await handle.pool.query<{ blob_id: string }>('SELECT blob_id FROM blobs');
      expect(remBlobRows.map((r) => r.blob_id)).not.toContain(bOrphanDeleted.id);
    } finally {
      await handle.close();
    }
  });

  it('exposes annotations & BibTeX contentHtml over LAN loadMobileSnapshot and records leafHistory + yjs_snapshots hydration on LAN patchLeaf', async () => {
    const root = createTempDir('cure-v060-lan-parity-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const handle = await openInstrumentedDiskPool(path.join(vaultDir, 'cure.db'));

    try {
      const now = Date.now();
      const parsedBib = parseBibTeX(
        '@article{shannon1948, title={A Mathematical Theory of Communication}, author={Shannon, Claude E.}, journal={Bell System Technical Journal}, year={1948}}'
      )[0]!;
      const bibHtml = embedBibMetaInHtml('', parsedBib);

      const baseSnap = academicYjs.buildMarkdownYjsUpdate([], '## 桌面端初始表格卡\n\n| A | B |\n| --- | --- |\n| 1 | 2 |');
      const baseVec = Y.encodeStateVectorFromUpdate(baseSnap);

      await handle.pool.execute([
        {
          sql: `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
                VALUES ('desk-lan', '局域网同步板', 'spatial', NULL, '{"x":0,"y":0,"zoom":1}', ?, ?, NULL)`,
          params: [now, now]
        },
        {
          sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
                VALUES ('src-bib-1', 'markdown', 'A Mathematical Theory of Communication', NULL, NULL, '全文笔记内容', ?, '摘要', 0, 'Shannon', '', ?, ?, NULL)`,
          params: [bibHtml, now, now]
        },
        {
          sql: `INSERT INTO annotations(id, source_id, kind, page, rotation, rects_json, quote, note, color, anchor_prefix, anchor_suffix, sort_key, leaf_id, created_at, updated_at, deleted_at_hlc)
                VALUES ('ann-lan-1', 'src-bib-1', 'pdf_text', 3, 0, '[{"x":0.1,"y":0.2,"width":0.5,"height":0.04}]', '信道容量定理原文', '关键推导', 'amber', '', '', '000003:02000:01000', NULL, ?, ?, NULL)`,
          params: [now, now]
        },
        {
          sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
                VALUES ('leaf-lan-1', '桌面端初始表格卡', '桌面端初始表格卡', '## 桌面端初始表格卡\n\n| A | B |\n| --- | --- |\n| 1 | 2 |', '[]', 'note', 'user', 'note', '', '{}', ?, ?, NULL)`,
          params: [now, now]
        },
        {
          sql: 'INSERT INTO yjs_snapshots(leaf_id, snapshot_blob, state_vector, updated_at) VALUES (?, ?, ?, ?)',
          params: ['leaf-lan-1', Buffer.from(baseSnap), Buffer.from(baseVec), now]
        }
      ]);

      // 1) `loadMobileSnapshot` includes `annotations` and `sources.contentHtml` / `contentMd`
      const snap = await loadMobileSnapshot(handle.pool);
      expect(snap.annotations).toHaveLength(1);
      expect(snap.annotations[0]?.quote).toBe('信道容量定理原文');
      expect(snap.sources[0]?.contentMd).toBe('全文笔记内容');
      expect(extractSourceBibMeta(snap.sources[0]!)?.citekey).toBe('shannon1948');

      // 2) `patchLeaf` over LAN bridge hydrates `yjs_snapshots` AND records desktop baseline + mobile-lan edit in `leafHistory`
      const clock = new HlcClock('desktop-lan-host');
      const store = createMobileBridgeStore({
        getPool: () => handle.pool,
        blobsDir,
        tickHlc: async () => clock.tick(),
        notifyAll: () => {}
      });

      const patchedMd = '## 手机局域网修订表格卡\n\n| A | B |\n| --- | --- |\n| 1 | 99 |\n\n新增公式 $H(X)$ 与引用 [@shannon1948]。';
      const patchRes = await store.patchLeaf('leaf-lan-1', { contentMd: patchedMd });
      expect(patchRes.status).toBe(200);

      const revs = await listLeafRevisions(vaultDir, 'leaf-lan-1', { order: 'asc' });
      expect(revs).toHaveLength(2); // desktop baseline + mobile-lan edit!
      expect(revs[0]?.title).toBe('桌面端初始表格卡');
      expect(revs[1]?.title).toBe('手机局域网修订表格卡');
      expect(revs[1]?.deviceId).toBe('mobile-lan');

      const updRows = await handle.pool.query<{ update_blob: Uint8Array }>(
        "SELECT update_blob FROM yjs_updates WHERE leaf_id = 'leaf-lan-1' ORDER BY id ASC"
      );
      const mergedDoc = academicYjs.reconcileYjsUpdatesToMarkdown(
        updRows.map((r) => new Uint8Array(r.update_blob)),
        baseSnap
      );
      expect(mergedDoc?.contentMd).toContain('| 1 | 99 |');
      expect(mergedDoc?.contentMd).toContain('$H(X)$');
      expect(mergedDoc?.contentMd).toContain('[@shannon1948]');
    } finally {
      await handle.close();
    }
  });
});
