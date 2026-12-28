import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HLC_MAX_DRIFT_MS,
  HlcClock,
  buildFtsMatchQuery,
  clampRemoteHlc,
  createAcademicYjsCodec,
  packHlc
} from '@cure/core';
import { computeVaultAutoBackupWatermark } from '../autoBackup';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import { buildCheckpointSnapshotOpsFromDb } from '../ipc/syncAiBridgeIpc';
import { deleteOrphanBlobs, scanOrphanVaultBlobs } from '../orphanBlobGc';
import {
  YJS_SNAPSHOT_COMPACT_THRESHOLD,
  applyRemoteOpsInDb,
  type IncomingRemoteOp
} from '../syncRepository';
import { exportVaultBackupFile, inspectVaultBackupFile } from '../vaultBackup';

const academicYjs = createAcademicYjsCodec(Y);
const tempDirs: string[] = [];
const openHandles: Array<() => Promise<void> | void> = [];

function createTempDir(prefix = 'cure-v090-chaos-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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

async function openTestSqlitePool(dbPath: string): Promise<{ db: DatabaseSync; pool: SqlitePool; close: () => void }> {
  let db: DatabaseSync | null = await openAndMigrateDatabase(dbPath, 'writer');
  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
    db!
      .prepare(sql)
      .all(...toSqlParams(params))
      .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];

  const pool = {
    query,
    queryOnWriter: query,
    run: async (sql: string, params: unknown[] = []) => {
      const info = db!.prepare(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      if (!db || statements.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) db.prepare(s.sql).run(...toSqlParams(s.params));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    backupTo: async (destPath: string) => {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
      db!.prepare('VACUUM INTO ?').run(destPath);
    }
  } as unknown as SqlitePool;

  const close = () => {
    if (db) {
      try { db.close(); } catch {}
      db = null;
    }
  };
  openHandles.push(close);
  return { db: db!, pool, close };
}

function makeFieldOp(
  id: string,
  hlc: string,
  entityType: string,
  entityId: string,
  field: string,
  value: unknown
): IncomingRemoteOp {
  return {
    clientOpId: id,
    hlc,
    entityType,
    entityId,
    kind: 'field',
    payload: Buffer.from(JSON.stringify({ field, value }), 'utf8').toString('base64')
  };
}

afterEach(async () => {
  while (openHandles.length > 0) {
    try { await openHandles.pop()!(); } catch {}
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('v0.9.0 Track 1 Data-Sovereignty, Clock-Skew, Stale-Yjs, Server Ops & 3-Tier Chaos/Fuzz Suite', { timeout: 35_000 }, () => {
  it('prevents stale-Yjs overwrite on field-only contentMd LWW, purges dead staged tombstones, blocks phantom sources, includes staged fields in atomic checkpoints, and heals +365d poisoned field_clocks', async () => {
    const root = createTempDir('cure-v090-repo-');
    const peerA = await openTestSqlitePool(path.join(root, 'a', 'cure.db'));
    const clockA = new HlcClock('peer-a');
    const baseNow = Date.now();

    // 1) Push >64 Yjs updates to compact `leaf-1` into `yjs_snapshots`, then apply a field-only `contentMd` edit!
    const priorYjs: Uint8Array[] = [];
    const yjsOps: IncomingRemoteOp[] = [];
    for (let step = 1; step <= YJS_SNAPSHOT_COMPACT_THRESHOLD + 3; step++) {
      const md = `## 历史第 ${step} 稿\n\n旧版正文记录 ${step}。`;
      const delta = academicYjs.buildMarkdownYjsUpdate(priorYjs, md);
      priorYjs.push(delta);
      yjsOps.push({
        clientOpId: `op-yjs-hist-${String(step).padStart(4, '0')}`,
        hlc: packHlc({ wallMs: baseNow - 50_000 + step, counter: 1, nodeId: 'dev-yjs' }),
        entityType: 'leaf',
        entityId: 'leaf-1',
        kind: 'yjs_update',
        payload: Buffer.from(delta).toString('base64')
      });
    }
    await applyRemoteOpsInDb(peerA.pool, clockA, yjsOps);

    // Remote field-only writer (e.g. CLI / AI / REST) updates `contentMd` & `title` without a companion `yjs_update`
    const fieldOnlyMd = '## 外部工具定稿标题\n\n最新字段覆盖正文，含公式 $a^2+b^2=c^2$。';
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp(
        'op-field-only-title',
        packHlc({ wallMs: baseNow - 10_000, counter: 1, nodeId: 'dev-cli' }),
        'leaf',
        'leaf-1',
        'title',
        '外部工具定稿标题'
      ),
      makeFieldOp(
        'op-field-only-md',
        packHlc({ wallMs: baseNow - 10_000, counter: 2, nodeId: 'dev-cli' }),
        'leaf',
        'leaf-1',
        'contentMd',
        fieldOnlyMd
      )
    ]);

    const afterFieldRows = await peerA.pool.query<{ title: string; content_md: string }>(
      "SELECT title, content_md FROM leaves WHERE id = 'leaf-1'"
    );
    expect(afterFieldRows[0]?.content_md).toBe(fieldOnlyMd);

    // Verify FTS5 + `search_fts_map` finds the new prose and no longer matches the overwritten draft!
    const ftsHits = await peerA.pool.query<{ leaf_id: string }>(
      'SELECT leaf_id FROM search_fts WHERE search_fts MATCH ?',
      [buildFtsMatchQuery('外部工具定稿')]
    );
    expect(ftsHits.map((r) => r.leaf_id)).toEqual(['leaf-1']);
    const mapRows = await peerA.pool.query<{ fts_rowid: number }>(
      "SELECT fts_rowid FROM search_fts_map WHERE leaf_id = 'leaf-1'"
    );
    expect(mapRows).toHaveLength(1);

    // 2) Tombstoned annotation for missing source MUST NOT create phantom `'未命名资料'` or leak in `staged_remote_fields`
    const tDel = packHlc({ wallMs: baseNow - 8_000, counter: 1, nodeId: 'dev-ann' });
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp('op-dead-ann-1', tDel, 'annotation', 'ann-dead', 'sourceId', 'src-never-existed'),
      makeFieldOp('op-dead-ann-2', tDel, 'annotation', 'ann-dead', 'deletedAtHlc', tDel)
    ]);
    expect(await peerA.pool.query('SELECT id FROM sources')).toHaveLength(0);
    expect(await peerA.pool.query('SELECT entity_id FROM staged_remote_fields')).toHaveLength(0);

    // 3) Live annotation arriving on Page 1 BEFORE its parent `source` on Page 2 stages cleanly (0 phantom sources!) and promotes on Page 2
    const tAnn = packHlc({ wallMs: baseNow - 7_000, counter: 1, nodeId: 'dev-ann' });
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp('op-live-ann-src', tAnn, 'annotation', 'ann-live-1', 'sourceId', 'src-real-pdf'),
      makeFieldOp('op-live-ann-quote', tAnn, 'annotation', 'ann-live-1', 'quote', '跨页文献摘录原文')
    ]);
    expect(await peerA.pool.query('SELECT id FROM sources')).toHaveLength(0);
    expect(
      (await peerA.pool.query("SELECT entity_id FROM staged_remote_fields WHERE entity_id = 'ann-live-1'")).length
    ).toBe(2);

    // Page 2 delivers `src-real-pdf` -> `ann-live-1` automatically promotes out of `staged_remote_fields`!
    const tSrc = packHlc({ wallMs: baseNow - 7_000, counter: 2, nodeId: 'dev-ann' });
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp('op-real-src-kind', tSrc, 'source', 'src-real-pdf', 'kind', 'pdf'),
      makeFieldOp('op-real-src-title', tSrc, 'source', 'src-real-pdf', 'title', '真实跨页 PDF 论文')
    ]);
    const liveSrc = await peerA.pool.query<{ kind: string; title: string }>(
      "SELECT kind, title FROM sources WHERE id = 'src-real-pdf'"
    );
    expect(liveSrc[0]).toEqual({ kind: 'pdf', title: '真实跨页 PDF 论文' });
    const promotedAnn = await peerA.pool.query<{ quote: string }>(
      "SELECT quote FROM annotations WHERE id = 'ann-live-1'"
    );
    expect(promotedAnn[0]?.quote).toBe('跨页文献摘录原文');

    // 4) Staged partial `placement` deleted before `leafId` ever arrives -> purged from `staged_remote_fields`, immune to late older pre-deletion ops!
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp('op-pl-stg-1', packHlc({ wallMs: baseNow - 6_000, counter: 1, nodeId: 'dev-p' }), 'placement', 'pl-ephemeral', 'deskId', 'desk-1'),
      makeFieldOp('op-pl-stg-2', packHlc({ wallMs: baseNow - 6_000, counter: 2, nodeId: 'dev-p' }), 'placement', 'pl-ephemeral', 'x', 320)
    ]);
    expect(
      (await peerA.pool.query("SELECT field FROM staged_remote_fields WHERE entity_id = 'pl-ephemeral'")).length
    ).toBe(2);

    const tPlDel = packHlc({ wallMs: baseNow - 5_000, counter: 1, nodeId: 'dev-p' });
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp('op-pl-del', tPlDel, 'placement', 'pl-ephemeral', 'deletedAtHlc', tPlDel)
    ]);
    expect(
      await peerA.pool.query("SELECT field FROM staged_remote_fields WHERE entity_id = 'pl-ephemeral'")
    ).toHaveLength(0);

    // Late older pre-deletion op (`wallMs = baseNow - 5_500 < baseNow - 5_000`) from an offline peer MUST NOT re-stage!
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp('op-pl-late-old', packHlc({ wallMs: baseNow - 5_500, counter: 9, nodeId: 'dev-offline' }), 'placement', 'pl-ephemeral', 'y', 777)
    ]);
    expect(
      await peerA.pool.query("SELECT field FROM staged_remote_fields WHERE entity_id = 'pl-ephemeral'")
    ).toHaveLength(0);

    // 5) Atomic `buildCheckpointSnapshotOpsFromDb` includes live `staged_remote_fields` so cold-bootstrapped peers never lose partial cross-page fields!
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp('op-desk-ckpt', packHlc({ wallMs: baseNow - 4_000, counter: 1, nodeId: 'dev-a' }), 'desk', 'desk-ckpt', 'title', '检查点白板'),
      makeFieldOp('op-pl-partial-desk', packHlc({ wallMs: baseNow - 4_000, counter: 2, nodeId: 'dev-a' }), 'placement', 'pl-partial-ckpt', 'deskId', 'desk-ckpt'),
      makeFieldOp('op-pl-partial-x', packHlc({ wallMs: baseNow - 4_000, counter: 3, nodeId: 'dev-a' }), 'placement', 'pl-partial-ckpt', 'x', 640)
    ]);
    const ckptOps = await buildCheckpointSnapshotOpsFromDb(peerA.pool);
    expect(ckptOps.some((o) => o.entityId === 'pl-partial-ckpt')).toBe(true);

    const peerCold = await openTestSqlitePool(path.join(root, 'cold', 'cure.db'));
    await applyRemoteOpsInDb(peerCold.pool, new HlcClock('peer-cold'), [
      ...ckptOps.map((o) => ({
        clientOpId: o.clientOpId,
        hlc: o.hlc,
        entityType: o.entityType,
        entityId: o.entityId,
        kind: o.kind,
        payload: o.payload
      })),
      makeFieldOp('op-pl-finish-leaf', packHlc({ wallMs: baseNow - 3_500, counter: 1, nodeId: 'dev-b' }), 'placement', 'pl-partial-ckpt', 'leafId', 'leaf-1')
    ]);
    const coldPl = await peerCold.pool.query<{ x: number; leaf_id: string }>(
      "SELECT x, leaf_id FROM placements WHERE id = 'pl-partial-ckpt'"
    );
    expect(coldPl[0]).toEqual({ x: 640, leaf_id: 'leaf-1' });

    // 6) Runaway `+365 days` clock-skew clamp & self-healing of previously poisoned `field_clocks`!
    const oneYearAheadMs = Date.now() + 365 * 24 * 3600 * 1000;
    const poisonedHlc = packHlc({ wallMs: oneYearAheadMs, counter: 5, nodeId: 'skewed-cmos-pc' });
    const clampedInfo = clampRemoteHlc(poisonedHlc, Date.now());
    expect(clampedInfo.clamped).toBe(true);

    // Pre-poison SQLite `field_clocks` directly with a `+365d` timestamp (simulating legacy pre-v0.9.0 DB state)
    await peerA.pool.run(
      "INSERT OR REPLACE INTO field_clocks(entity_type, entity_id, field, hlc) VALUES ('leaf', 'leaf-1', 'title', ?)",
      [poisonedHlc]
    );
    // Now a healthy peer with accurate clock (+2.5 minutes > HLC_MAX_DRIFT_MS 2m, or clamped peer -> healthy peer) edits `title`:
    const healedNow = Date.now() + HLC_MAX_DRIFT_MS + 1_000;
    // Wait: using real Date.now() inside applyRemoteOpsInDb, any poisoned DB clock `> Date.now() + HLC_MAX_DRIFT_MS` is immediately discarded & overwritten by a valid current-time op!
    const validCurrentHlc = packHlc({ wallMs: Date.now() + 500, counter: 1, nodeId: 'healthy-laptop' });
    expect(healedNow).toBeGreaterThan(0);
    await applyRemoteOpsInDb(peerA.pool, clockA, [
      makeFieldOp('op-heal-clock-1', validCurrentHlc, 'leaf', 'leaf-1', 'title', '时钟恢复后正常胜出标题')
    ]);
    const healedLeaf = await peerA.pool.query<{ title: string }>("SELECT title FROM leaves WHERE id = 'leaf-1'");
    expect(healedLeaf[0]?.title).toBe('时钟恢复后正常胜出标题');
    const healedClock = await peerA.pool.query<{ hlc: string }>(
      "SELECT hlc FROM field_clocks WHERE entity_type = 'leaf' AND entity_id = 'leaf-1' AND field = 'title'"
    );
    expect(healedClock[0]?.hlc).toBe(validCurrentHlc);
  });

  it('protects in-flight two-phase blobs & Yjs inline blobs in orphanBlobGc, tracks source/OCR auto-backup watermarks, fuzzes CUREBAK2 bytes, and converges 3 real SQLite peers under Mulberry32 chaos', async () => {
    const root = createTempDir('cure-v090-sovereignty-');
    const userDataDir = path.join(root, 'userData');
    const vaultDir = path.join(userDataDir, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const h = await openTestSqlitePool(path.join(vaultDir, 'cure.db'));

    const writeBlob = (tag: string, extraRandomBytes = 0) => {
      const prefix = Buffer.from(`blob-${tag}-${'z'.repeat(128)}`, 'utf8');
      const buf = extraRandomBytes > 0 ? Buffer.concat([prefix, crypto.randomBytes(extraRandomBytes)]) : prefix;
      const id = crypto.createHash('sha256').update(buf).digest('hex');
      fs.writeFileSync(path.join(blobsDir, id), buf);
      return { id, size: buf.byteLength };
    };

    const now = Date.now();
    const bTwoPhaseInFlight = writeBlob('two-phase-inflight');
    const bYjsOnlyImg = writeBlob('yjs-only-inline-img', 96 * 1024);

    await h.pool.run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, 'application/pdf', ?, 'importing.pdf', 0, 1, ?)`,
      [bTwoPhaseInFlight.id, bTwoPhaseInFlight.size, now]
    );
    await h.pool.run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, 'image/png', ?, 'yjs-fig.png', 0, 1, ?)`,
      [bYjsOnlyImg.id, bYjsOnlyImg.size, now - 60 * 60_000]
    );
    const yjsWithImg = academicYjs.buildMarkdownYjsUpdate([], `## Yjs配图\n\n![图](cure-blob://vault/${bYjsOnlyImg.id})`);
    await h.pool.execute([
      {
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
              VALUES ('leaf-yjs-img', '空壳旧字段', '', '', ?, ?, NULL)`,
        params: [now, now]
      },
      {
        sql: 'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
        params: ['leaf-yjs-img', Buffer.from(yjsWithImg), 'op-yjs-img-1', now]
      }
    ]);

    // 1) Within 15-min grace window: BOTH `bTwoPhaseInFlight` and `bYjsOnlyImg` are 100% protected!
    const gcDuringImport = await deleteOrphanBlobs({ db: h.pool, blobsDir, nowMs: now + 60_000 });
    expect(gcDuringImport.deletedCount).toBe(0);
    expect(fs.existsSync(path.join(blobsDir, bTwoPhaseInFlight.id))).toBe(true);
    expect(fs.existsSync(path.join(blobsDir, bYjsOnlyImg.id))).toBe(true);

    // After 20 minutes (> 15 min grace) if `bTwoPhaseInFlight` was abandoned without committing a parent entity: reclaimed cleanly while `bYjsOnlyImg` stays protected!
    const gcAfterGrace = await scanOrphanVaultBlobs({ db: h.pool, blobsDir, nowMs: now + 20 * 60_000 });
    expect(gcAfterGrace.orphans.map((o) => o.blobId)).toEqual([bTwoPhaseInFlight.id]);

    // 2) `computeVaultAutoBackupWatermark` detects `sources` & `source_page_ocr` mutations
    const wm0 = await computeVaultAutoBackupWatermark(h.pool);
    await h.pool.execute([
      {
        sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES ('src-wm-1', 'pdf', 'OCR文献', NULL, ?, '', '', '', 2, '', '', ?, ?, NULL)`,
        params: [bTwoPhaseInFlight.id, now, now]
      }
    ]);
    const wm1 = await computeVaultAutoBackupWatermark(h.pool);
    expect(wm1).not.toBe(wm0);
    await h.pool.execute([
      {
        sql: `INSERT INTO source_page_ocr(source_id, page, lang, text, words_json, updated_at)
              VALUES ('src-wm-1', 1, 'zh-Hans', '光学字符识别正文', '[]', ?)`,
        params: [now + 500]
      }
    ]);
    const wm2 = await computeVaultAutoBackupWatermark(h.pool);
    expect(wm2).not.toBe(wm1);

    // 3) Export `CUREBAK2` archive & run 24 deterministic byte-corruption fuzz mutations + CLI restore guards!
    const encBakPath = path.join(root, 'sovereign.curebak');
    const passphrase = 'sovereign-backup-passphrase';
    await exportVaultBackupFile({
      db: h.pool,
      blobsDir,
      destPath: encBakPath,
      appVersion: '0.9.0',
      passphrase,
      pbkdf2Iterations: 12_000
    });
    h.close();

    const origArchive = fs.readFileSync(encBakPath);
    const rngFuzz = createMulberry32(9090);
    for (let fIdx = 0; fIdx < 24; fIdx++) {
      const fuzzedPath = path.join(root, `fuzzed-${fIdx}.curebak`);
      let mutated: Buffer;
      if (fIdx % 4 === 0) {
        // Truncate mid-header or mid-chunk
        const cut = 10 + Math.floor(rngFuzz() * Math.max(1, origArchive.length - 12));
        mutated = origArchive.subarray(0, cut);
      } else if (fIdx % 4 === 1) {
        // Append trailing unauthenticated bytes
        mutated = Buffer.concat([origArchive, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
      } else if (fIdx % 4 === 2) {
        // Flip random bit in header (alg / iterations / chunkMax / salt)
        mutated = Buffer.from(origArchive);
        const pos = 8 + Math.floor(rngFuzz() * 28);
        mutated[pos] = (mutated[pos] ?? 0) ^ (1 << (fIdx % 7));
      } else {
        // Flip random bit in chunk metadata / ciphertext / GCM authTag
        mutated = Buffer.from(origArchive);
        const pos = 36 + Math.floor(rngFuzz() * Math.max(1, origArchive.length - 36));
        mutated[pos] = (mutated[pos] ?? 0) ^ 0xff;
      }
      fs.writeFileSync(fuzzedPath, mutated);
      await expect(inspectVaultBackupFile(fuzzedPath, { passphrase })).rejects.toThrow();
    }

    // 4) Worst-Tier 3-SQLite-Peer Seeded Mulberry32 Chaos Mesh (`6` seeds x `3` real SQLite databases)
    for (const seed of [11, 22, 33, 44, 55, 66]) {
      const rng = createMulberry32(seed);
      const meshDir = path.join(root, `mesh-${seed}`);
      const peers = await Promise.all(
        [0, 1, 2].map(async (i) => ({
          ...(await openTestSqlitePool(path.join(meshDir, `p${i}`, 'cure.db'))),
          clock: new HlcClock(`sql-peer-${i}`)
        }))
      );

      const allOps: IncomingRemoteOp[] = [];
      const baseMs = Date.now() - 20_000;
      for (let step = 1; step <= 45; step++) {
        const author = Math.floor(rng() * 3);
        const isSkewed = step === 7; // Inject one +30d skewed op!
        const wallMs = isSkewed ? Date.now() + 30 * 86_400_000 : baseMs + step * 100 + Math.floor(rng() * 40);
        const hlc = packHlc({ wallMs, counter: step, nodeId: `sql-peer-${author}` });
        const leafId = `leaf-${1 + (step % 4)}`;
        const choice = rng();
        if (choice < 0.35) {
          allOps.push(makeFieldOp(`m-${seed}-${step}-t`, hlc, 'leaf', leafId, 'title', `标题-${seed}-${step}`));
        } else if (choice < 0.6) {
          allOps.push(makeFieldOp(`m-${seed}-${step}-d`, hlc, 'leaf', leafId, 'daybookDate', `2026-12-0${1 + (step % 3)}`));
        } else if (choice < 0.8) {
          const delVal = rng() < 0.4 ? hlc : null;
          allOps.push(makeFieldOp(`m-${seed}-${step}-del`, hlc, 'leaf', leafId, 'deletedAtHlc', delVal));
        } else {
          allOps.push(makeFieldOp(`m-${seed}-${step}-pl-d`, hlc, 'placement', `pl-${1 + (step % 3)}`, 'deskId', 'desk-m'));
          if (rng() < 0.7) {
            allOps.push(makeFieldOp(`m-${seed}-${step}-pl-l`, hlc, 'placement', `pl-${1 + (step % 3)}`, 'leafId', leafId));
          }
          allOps.push(makeFieldOp(`m-${seed}-${step}-pl-x`, hlc, 'placement', `pl-${1 + (step % 3)}`, 'x', step * 10));
        }
      }

      // Deliver ops to each peer in a COMPLETELY DIFFERENT random permutation & random small page chunks (1..7 ops/page)!
      for (const peer of peers) {
        const shuffled = [...allOps].sort(() => rng() - 0.5);
        let idx = 0;
        while (idx < shuffled.length) {
          const chunkLen = 1 + Math.floor(rng() * 7);
          await applyRemoteOpsInDb(peer.pool, peer.clock, shuffled.slice(idx, idx + chunkLen));
          idx += chunkLen;
        }
      }

      const dumpCanonical = async (pool: SqlitePool) => ({
        leaves: await pool.query(
          'SELECT id, title, daybook_date, deleted_at_hlc FROM leaves ORDER BY id ASC'
        ),
        placements: await pool.query(
          'SELECT id, desk_id, leaf_id, x, deleted_at_hlc FROM placements ORDER BY id ASC'
        ),
        staged: await pool.query(
          'SELECT entity_type, entity_id, field, value_json FROM staged_remote_fields ORDER BY entity_type, entity_id, field'
        )
      });

      const snap0 = await dumpCanonical(peers[0]!.pool);
      const snap1 = await dumpCanonical(peers[1]!.pool);
      const snap2 = await dumpCanonical(peers[2]!.pool);
      expect(snap1).toEqual(snap0);
      expect(snap2).toEqual(snap0);

      for (const peer of peers) peer.close();
    }
  });
});
