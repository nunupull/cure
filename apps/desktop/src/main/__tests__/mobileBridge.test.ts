import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { HlcClock } from '@cure/core';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import { startMobileBridge, type MobileBridgeHandle } from '../mobileBridge';
import { ensureVaultSeeded } from '../welcomeSeedRefresh';
import { reconcileYjsUpdatesToMarkdown } from '../yjsReconcile';

const tempDirs: string[] = [];
const openBridges: MobileBridgeHandle[] = [];
const openDbs: DatabaseSync[] = [];

function toSqlParams(params?: unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v instanceof Uint8Array) return v;
    return JSON.stringify(v);
  });
}

async function createDiskPool(dbPath: string): Promise<SqlitePool> {
  const db = await openAndMigrateDatabase(dbPath, 'writer');
  openDbs.push(db);
  const query = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> =>
    db
      .prepare(sql)
      .all(...toSqlParams(params))
      .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];

  return {
    query,
    queryOnWriter: query,
    run: async (sql: string, params: unknown[] = []) => {
      const info = db.prepare(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      if (statements.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) {
          db.prepare(s.sql).run(...toSqlParams(s.params));
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  } as unknown as SqlitePool;
}

afterEach(async () => {
  while (openBridges.length > 0) {
    await openBridges.pop()!.close();
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {}
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('LAN Mobile Bridge end-to-end HTTP + SQLite integration', () => {
  it('enforces token auth, uploads & streams blobs via blobs.blob_id, previews OCR/Markdown sources, and converges Yjs & topology mutations', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-mobile-bridge-'));
    tempDirs.push(root);
    const blobsDir = path.join(root, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const pool = await createDiskPool(path.join(root, 'cure.db'));
    await ensureVaultSeeded(pool);

    const clock = new HlcClock('lan-bridge-test');
    let externalNotifies = 0;
    const bridge = await startMobileBridge({
      getPool: () => pool,
      blobsDir,
      tickHlc: async () => clock.tick(),
      notifyExternalChange: () => {
        externalNotifies += 1;
      },
      preferredPort: 0
    });
    openBridges.push(bridge);

    const info = await bridge.getInfo();
    expect(info.running).toBe(true);
    const parsedUrl = new URL(info.url!);
    const token = parsedUrl.searchParams.get('pair')!;
    const base = `http://127.0.0.1:${info.port}`;

    // 1. Unauthorized requests must be rejected with 401
    const unauth = await fetch(`${base}/api/mobile/snapshot`);
    expect(unauth.status).toBe(401);

    const badPair = await fetch(`${base}/api/mobile/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'invalid-token' })
    });
    expect(badPair.status).toBe(401);

    const goodPair = await fetch(`${base}/api/mobile/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    expect(goodPair.status).toBe(200);

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    // 2. Upload file card -> verify blobs(blob_id), snapshot blob.id, blob streaming, and document preview
    const mdBytes = Buffer.from('# 田野调查笔记\n\n第一手访谈摘录与时间轴。', 'utf8');
    const expectedBlobId = crypto.createHash('sha256').update(mdBytes).digest('hex');

    const uploadRes = await fetch(`${base}/api/mobile/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        filename: 'field-notes.md',
        mime: 'text/markdown',
        base64: mdBytes.toString('base64'),
        caption: '田野调查原始附件'
      })
    });
    expect(uploadRes.status).toBe(200);
    const uploadData = (await uploadRes.json()) as {
      ok: boolean;
      blobId: string;
      leafId: string;
      placementId: string;
    };
    expect(uploadData.ok).toBe(true);
    expect(uploadData.blobId).toBe(expectedBlobId);

    const snapRes = await fetch(`${base}/api/mobile/snapshot`, { headers: authHeaders });
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as {
      blobs: Array<{ id: string; filename: string; size: number }>;
    };
    expect(snap.blobs).toEqual([
      expect.objectContaining({
        id: expectedBlobId,
        filename: 'field-notes.md',
        size: mdBytes.byteLength
      })
    ]);

    const streamRes = await fetch(`${base}/api/mobile/blobs/${expectedBlobId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/markdown');
    expect(Buffer.from(await streamRes.arrayBuffer())).toEqual(mdBytes);

    const assetPreviewRes = await fetch(
      `${base}/api/mobile/preview?leafId=${encodeURIComponent(uploadData.leafId)}`,
      { headers: authHeaders }
    );
    expect(assetPreviewRes.status).toBe(200);
    const assetPreview = (await assetPreviewRes.json()) as {
      ok: boolean;
      pages: Array<{ page: number; text: string }>;
    };
    expect(assetPreview.ok).toBe(true);
    expect(assetPreview.pages[0]?.text).toContain('第一手访谈摘录');

    // 3. Seed an OCR-indexed PDF source and verify /api/mobile/preview?sourceId=... reads source_page_ocr
    const now = Date.now();
    await pool.execute([
      {
        sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES ('src-ocr-1', 'pdf', '扫描版古籍文献', NULL, NULL, '', '', '', 2, '', '', ?, ?, NULL)`,
        params: [now, now]
      },
      {
        sql: `INSERT INTO source_page_ocr(source_id, page, lang, text, words_json, updated_at)
              VALUES ('src-ocr-1', 1, 'zh-Hans', '第一页扫描识别正文', '[]', ?),
                     ('src-ocr-1', 2, 'zh-Hans', '第二页扫描识别正文', '[]', ?)`,
        params: [now, now]
      }
    ]);
    const ocrPreviewRes = await fetch(`${base}/api/mobile/preview?sourceId=src-ocr-1`, {
      headers: authHeaders
    });
    expect(ocrPreviewRes.status).toBe(200);
    const ocrPreview = (await ocrPreviewRes.json()) as {
      pages: Array<{ page: number; text: string }>;
    };
    expect(ocrPreview.pages).toEqual([
      { page: 1, text: '第一页扫描识别正文' },
      { page: 2, text: '第二页扫描识别正文' }
    ]);

    // 4. Capture quote card preserving sourceId/sourcePage, patch leaf Yjs update, attach-aside, reorder, and daily journal
    const capRes = await fetch(`${base}/api/mobile/capture`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        contentMd: '## 摘录批注\n\n关联连线与大纲锁定的补充卡片 #批注',
        sourceId: 'src-ocr-1',
        sourcePage: 2
      })
    });
    expect(capRes.status).toBe(200);
    const capData = (await capRes.json()) as { leafId: string; placementId: string };

    const patchRes = await fetch(
      `${base}/api/mobile/leaves/${encodeURIComponent(capData.leafId)}`,
      {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({
          contentMd: '## 摘录批注（已修订）\n\n手机端富文本编辑后同步至桌面 Yjs。'
        })
      }
    );
    expect(patchRes.status).toBe(200);

    const savedLeaf = await pool.query<{
      title: string;
      source_id: string | null;
      source_page: number | null;
    }>('SELECT title, source_id, source_page FROM leaves WHERE id = ?', [capData.leafId]);
    expect(savedLeaf[0]).toEqual({
      title: '摘录批注（已修订）',
      source_id: 'src-ocr-1',
      source_page: 2
    });

    const yjsRows = await pool.query<{ update_blob: Uint8Array }>(
      'SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC',
      [capData.leafId]
    );
    expect(yjsRows.length).toBeGreaterThanOrEqual(2);
    const merged = reconcileYjsUpdatesToMarkdown(yjsRows.map((r) => new Uint8Array(r.update_blob)));
    expect(merged?.contentMd).toContain('手机端富文本编辑后同步至桌面 Yjs');

    const asideRes = await fetch(
      `${base}/api/mobile/placements/${encodeURIComponent(capData.placementId)}/attach-aside`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ targetPlacementId: 'place-1' })
      }
    );
    expect(asideRes.status).toBe(200);

    const reorderRes = await fetch(
      `${base}/api/mobile/placements/${encodeURIComponent(capData.placementId)}/reorder`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ afterPlacementId: 'place-1' })
      }
    );
    expect(reorderRes.status).toBe(200);

    const journalRes = await fetch(`${base}/api/mobile/journal`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ date: '2026-12-24' })
    });
    expect(journalRes.status).toBe(200);
    expect(externalNotifies).toBeGreaterThanOrEqual(5);

    // 5. HTTP 206 Partial Content Range requests (required by iOS Safari <audio>/<video>), 416 guard, and handle cleanup on abort
    const headRes = await fetch(`${base}/api/mobile/blobs/${expectedBlobId}`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');

    const rangeRes = await fetch(`${base}/api/mobile/blobs/${expectedBlobId}`, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-9' }
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-9/${mdBytes.byteLength}`);
    expect(Buffer.from(await rangeRes.arrayBuffer())).toEqual(mdBytes.subarray(0, 10));

    const badRangeRes = await fetch(`${base}/api/mobile/blobs/${expectedBlobId}`, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=999999-1000000' }
    });
    expect(badRangeRes.status).toBe(416);

    // Aborted mid-stream blob download must immediately close underlying ReadStream so Windows NTFS can rename blobsDir
    const largeBlobBytes = crypto.randomBytes(512 * 1024);
    const largeBlobId = crypto.createHash('sha256').update(largeBlobBytes).digest('hex');
    fs.writeFileSync(path.join(blobsDir, largeBlobId), largeBlobBytes);
    await pool.run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, 'video/mp4', ?, 'clip.mp4', 0, 1, ?)`,
      [largeBlobId, largeBlobBytes.byteLength, Date.now()]
    );
    const abortCtrl = new AbortController();
    const streamAbortRes = await fetch(`${base}/api/mobile/blobs/${largeBlobId}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: abortCtrl.signal
    });
    expect(streamAbortRes.status).toBe(200);
    abortCtrl.abort();
    await new Promise((r) => setTimeout(r, 40));
    const renamedBlobsDir = `${blobsDir}-renamed`;
    fs.renameSync(blobsDir, renamedBlobsDir);
    fs.renameSync(renamedBlobsDir, blobsDir);
  });

  it('returns clean HTTP 500 JSON without crashing if a LAN request races during the restore pool-swap window', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-mobile-race-'));
    tempDirs.push(root);
    const blobsDir = path.join(root, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const pool = await createDiskPool(path.join(root, 'cure.db'));
    await ensureVaultSeeded(pool);

    let poolSwapping = false;
    const clock = new HlcClock('lan-race-test');
    const bridge = await startMobileBridge({
      getPool: () => {
        if (poolSwapping) throw new Error('Database not initialized');
        return pool;
      },
      blobsDir,
      tickHlc: async () => clock.tick(),
      notifyExternalChange: () => {},
      preferredPort: 0
    });
    openBridges.push(bridge);

    const info = await bridge.getInfo();
    const token = new URL(info.url!).searchParams.get('pair')!;
    const base = `http://127.0.0.1:${info.port}`;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    poolSwapping = true;
    const duringSwap = await fetch(`${base}/api/mobile/capture`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ contentMd: '## 恢复窗口并发写入测试' })
    });
    expect(duringSwap.status).toBe(500);
    const swapJson = (await duringSwap.json()) as { ok: boolean; error: string };
    expect(swapJson.ok).toBe(false);

    poolSwapping = false;
    const afterSwap = await fetch(`${base}/api/mobile/snapshot`, { headers: authHeaders });
    expect(afterSwap.status).toBe(200);
  });
});
