import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_LEAF_REVISIONS,
  diffRevisionLines,
  listLeafRevisions,
  prepareLeafRevisionRestore,
  recordLeafRevision,
  resolveLeafHistoryPath
} from '../leafHistory';

describe('leafHistory engine', () => {
  const tmpVaults: string[] = [];

  function makeVaultDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-leaf-history-test-'));
    tmpVaults.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tmpVaults.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('deduplicates consecutive identical hashes (including CRLF normalization) while recording non-consecutive reverts', async () => {
    const vaultDir = makeVaultDir();
    const leafId = 'leaf-alpha-01';

    const r1 = await recordLeafRevision({
      vaultDir,
      leafId,
      title: '初始草稿',
      contentMd: '# 初始草稿\n\n第一段正文。',
      deviceId: 'desk-win',
      createdAt: 1000
    });
    expect(r1.recorded).toBe(true);
    expect(r1.revisionsCount).toBe(1);
    expect(r1.revision.source).toBe('edit');

    const historyFile = path.join(vaultDir, 'history', `${leafId}.jsonl`);
    expect(fs.existsSync(historyFile)).toBe(true);

    // Consecutive save with identical content (using CRLF) must be skipped
    const r1Dup = await recordLeafRevision({
      vaultDir,
      leafId,
      title: '初始草稿',
      contentMd: '# 初始草稿\r\n\r\n第一段正文。',
      deviceId: 'desk-win',
      createdAt: 2000
    });
    expect(r1Dup.recorded).toBe(false);
    expect(r1Dup.revisionsCount).toBe(1);
    expect(r1Dup.revision.revId).toBe(r1.revision.revId);

    // Distinct edit v2
    const r2 = await recordLeafRevision({
      vaultDir,
      leafId,
      title: '修订稿',
      contentMd: '# 修订稿\n\n补充第二段证据。',
      deviceId: 'desk-win',
      createdAt: 3000
    });
    expect(r2.recorded).toBe(true);
    expect(r2.revisionsCount).toBe(2);

    // Reverting back to v1 content non-consecutively MUST record a new revision entry
    const r3 = await recordLeafRevision({
      vaultDir,
      leafId,
      title: '初始草稿',
      contentMd: '# 初始草稿\n\n第一段正文。',
      deviceId: 'desk-win',
      createdAt: 4000
    });
    expect(r3.recorded).toBe(true);
    expect(r3.revisionsCount).toBe(3);

    const listedDesc = await listLeafRevisions(vaultDir, leafId);
    expect(listedDesc.map((r) => r.createdAt)).toEqual([4000, 3000, 1000]);

    const listedAsc = await listLeafRevisions(vaultDir, leafId, { order: 'asc' });
    expect(listedAsc.map((r) => r.createdAt)).toEqual([1000, 3000, 4000]);
  });

  it('enforces the 50-revision cap atomically and leaves zero temporary files under concurrent writes', async () => {
    const vaultDir = makeVaultDir();
    const leafId = 'leaf-cap-50';

    for (let i = 1; i <= 64; i++) {
      const res = await recordLeafRevision({
        vaultDir,
        leafId,
        title: `版本 ${i}`,
        contentMd: `# 版本 ${i}\n\n内容演进第 ${i} 步。`,
        deviceId: 'device-a',
        createdAt: 10_000 + i * 100
      });
      expect(res.recorded).toBe(true);
      expect(res.revisionsCount).toBe(Math.min(i, DEFAULT_MAX_LEAF_REVISIONS));
    }

    const all = await listLeafRevisions(vaultDir, leafId);
    expect(all).toHaveLength(50);
    // Newest is #64, oldest retained is #15 (1..14 pruned)
    expect(all[0]?.title).toBe('版本 64');
    expect(all[49]?.title).toBe('版本 15');

    const top5 = await listLeafRevisions(vaultDir, leafId, { limit: 5 });
    expect(top5.map((r) => r.title)).toEqual(['版本 64', '版本 63', '版本 62', '版本 61', '版本 60']);

    // Concurrent writes on the same leafId serialize cleanly without temp file leftovers
    const concurrentLeaf = 'leaf-concurrent';
    await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        recordLeafRevision({
          vaultDir,
          leafId: concurrentLeaf,
          title: `并发 ${idx}`,
          contentMd: `并发写入内容 ${idx}`,
          createdAt: 50_000 + idx
        })
      )
    );
    const concurrentRevs = await listLeafRevisions(vaultDir, concurrentLeaf);
    expect(concurrentRevs).toHaveLength(16);

    const historyEntries = fs.readdirSync(path.join(vaultDir, 'history'));
    expect(historyEntries.filter((f) => f.includes('.tmp-'))).toEqual([]);
  }, 20_000);

  it('preserves sync-conflict provenance tags and supports non-destructive 1-click restore backups', async () => {
    const vaultDir = makeVaultDir();
    const leafId = 'leaf-conflict-test';

    const base = await recordLeafRevision({
      vaultDir,
      leafId,
      title: '双端基线',
      contentMd: '第一行\n第二行（离线修改 A）',
      source: 'edit',
      deviceId: 'laptop-a',
      createdAt: 1000
    });

    // Consecutive sync-conflict on the exact same hash promotes source to 'sync-conflict' without duplicating
    const promoted = await recordLeafRevision({
      vaultDir,
      leafId,
      title: '双端基线',
      contentMd: '第一行\n第二行（离线修改 A）',
      source: 'sync-conflict',
      deviceId: 'laptop-a',
      createdAt: 1200
    });
    expect(promoted.recorded).toBe(false);
    expect(promoted.revisionsCount).toBe(1);
    expect(promoted.revision.source).toBe('sync-conflict');

    // Divergent remote conflict snapshot
    const conflictB = await recordLeafRevision({
      vaultDir,
      leafId,
      title: '双端基线',
      contentMd: '第一行\n第二行（远端修改 B）',
      source: 'sync-conflict',
      deviceId: 'phone-b',
      createdAt: 2000
    });
    expect(conflictB.recorded).toBe(true);
    expect(conflictB.revision.source).toBe('sync-conflict');
    expect(conflictB.revision.deviceId).toBe('phone-b');

    // Prepare 1-click restore to `base.revision.revId` while card currently holds newer unsaved draft
    const restored = await prepareLeafRevisionRestore({
      vaultDir,
      leafId,
      targetRevId: base.revision.revId,
      currentTitle: '当前草稿',
      currentContentMd: '第一行\n第二行（恢复前的实时草稿）',
      deviceId: 'laptop-a',
      now: 3000
    });
    expect(restored.target.contentMd).toBe('第一行\n第二行（离线修改 A）');
    expect(restored.backupRecorded).toBe(true);
    expect(restored.backup.source).toBe('restore-backup');
    expect(restored.backup.contentMd).toBe('第一行\n第二行（恢复前的实时草稿）');

    const timeline = await listLeafRevisions(vaultDir, leafId);
    expect(timeline.map((r) => r.source)).toEqual(['restore-backup', 'sync-conflict', 'sync-conflict']);
  });

  it('survives corrupt or truncated JSONL lines, self-heals on write, and blocks path traversal', async () => {
    const vaultDir = makeVaultDir();
    const leafId = 'leaf-corrupt';
    const filePath = resolveLeafHistoryPath(vaultDir, leafId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    const validLine1 = JSON.stringify({
      revId: 'rev-good-1',
      leafId,
      createdAt: 1000,
      source: 'edit',
      title: '有效版本 1',
      contentMd: '第一版正常内容',
      deviceId: 'dev-1'
    });
    const validLine2 = JSON.stringify({
      revId: 'rev-good-2',
      leafId,
      createdAt: 2000,
      source: 'sync-conflict',
      title: '有效版本 2',
      contentMd: '第二版冲突备份',
      deviceId: 'dev-2'
    });

    fs.writeFileSync(
      filePath,
      [
        validLine1,
        '{truncated-json-after-power-loss...',
        '   ',
        '["unexpected", "array"]',
        '{"missingRevId": true, "createdAt": 1500}',
        validLine2,
        'not json at all'
      ].join('\n'),
      'utf8'
    );

    const recovered = await listLeafRevisions(vaultDir, leafId);
    expect(recovered.map((r) => r.revId)).toEqual(['rev-good-2', 'rev-good-1']);

    // Next write heals corrupt lines out of the JSONL file
    await recordLeafRevision({
      vaultDir,
      leafId,
      title: '有效版本 3',
      contentMd: '第三版恢复正常写入',
      createdAt: 3000
    });
    const rawLines = fs
      .readFileSync(filePath, 'utf8')
      .trim()
      .split('\n');
    expect(rawLines).toHaveLength(3);
    for (const ln of rawLines) {
      expect(() => JSON.parse(ln)).not.toThrow();
    }

    // Windows NTFS colon IDs encode safely inside history/, while traversal throws
    const colonPath = resolveLeafHistoryPath(vaultDir, 'daybook:2026-06-15');
    expect(path.dirname(colonPath)).toBe(path.join(path.resolve(vaultDir), 'history'));
    expect(path.basename(colonPath)).toBe('daybook%3A2026-06-15.jsonl');

    expect(() => resolveLeafHistoryPath(vaultDir, '../outside')).toThrow();
    expect(() => resolveLeafHistoryPath(vaultDir, 'sub/leaf')).toThrow();
    expect(() => resolveLeafHistoryPath(vaultDir, 'sub\\leaf')).toThrow();
    expect(() => resolveLeafHistoryPath(vaultDir, '..')).toThrow();
    expect(() => resolveLeafHistoryPath(vaultDir, '   ')).toThrow();
  });

  it('computes accurate Myers line-level additions, removals, and line numbers', () => {
    expect(diffRevisionLines('', '')).toEqual([]);

    const oldMd = ['# 标题', '', '保留首段', '旧的第二段', '将被删除的尾注', '共同结尾'].join('\r\n');
    const newMd = ['# 标题', '', '保留首段', '新的第二段', '新增第三段补充', '共同结尾'].join('\n');

    const diff = diffRevisionLines(oldMd, newMd);
    expect(diff).toEqual([
      { type: 'equal', text: '# 标题', oldLineNumber: 1, newLineNumber: 1 },
      { type: 'equal', text: '', oldLineNumber: 2, newLineNumber: 2 },
      { type: 'equal', text: '保留首段', oldLineNumber: 3, newLineNumber: 3 },
      { type: 'remove', text: '旧的第二段', oldLineNumber: 4, newLineNumber: null },
      { type: 'remove', text: '将被删除的尾注', oldLineNumber: 5, newLineNumber: null },
      { type: 'add', text: '新的第二段', oldLineNumber: null, newLineNumber: 4 },
      { type: 'add', text: '新增第三段补充', oldLineNumber: null, newLineNumber: 5 },
      { type: 'equal', text: '共同结尾', oldLineNumber: 6, newLineNumber: 6 }
    ]);
  });
});
