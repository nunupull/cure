import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildFtsMatchQuery,
  sanitizeFilename,
  tokenizeForFts,
  type Desk,
  type Leaf,
  type VaultSnapshot
} from '@cure/core';
import { DB_MIGRATIONS } from '../db/migrations';
import type { SqlitePool } from '../db/pool';
import {
  VaultMirrorManager,
  parseMirrorMarkdown,
  serializeLeafToMirrorMarkdown
} from '../vaultMirror';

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

function createTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const migration of DB_MIGRATIONS) {
    for (const stmt of migration.statements) {
      db.exec(stmt);
    }
  }

  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    return db.prepare(sql).all(...toSqlParams(params)).map((r) => Object.assign({}, r)) as T[];
  };

  const pool = {
    query,
    queryOnWriter: query,
    run: async (sql: string, params: unknown[] = []) => {
      const info = db.prepare(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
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

  return { db, pool };
}

function makeLeaf(overrides: Partial<Leaf> & { id: string }): Leaf {
  const now = Date.parse('2026-06-15T08:30:00.000Z');
  return {
    title: 'Sample Leaf',
    plainText: 'Sample Leaf\nHello world',
    contentMd: '# Sample Leaf\n\nHello world',
    tags: [],
    status: 'note',
    sourceId: null,
    sourcePage: null,
    sourceAnnotationId: null,
    daybookDate: null,
    createdBy: 'user',
    kind: 'note',
    widgetCode: '',
    widgetData: {},
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null,
    ...overrides
  };
}

function makeDesk(overrides: Partial<Desk> & { id: string }): Desk {
  const now = Date.parse('2026-06-15T08:30:00.000Z');
  return {
    title: 'Main Desk',
    flowMode: 'spatial',
    parentDeskId: null,
    viewport: { x: 0, y: 0, zoom: 1 },
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null,
    ...overrides
  };
}

function makeSnapshot(leaves: Leaf[], desks: Desk[] = []): VaultSnapshot {
  return {
    meta: {
      vaultId: 'vault-test',
      deviceId: 'device-test',
      encryptionMode: 'none',
      lastPulledSeq: 0,
      schemaVersion: 4,
      serverUrl: null,
      syncEnabled: false
    },
    leaves,
    desks,
    folios: [],
    placements: [],
    threads: [],
    blobs: [],
    sources: [],
    annotations: [],
    inkStrokes: [],
    yjsStates: {}
  };
}

function insertLeaf(db: DatabaseSync, leaf: Leaf): void {
  db.prepare(
    `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    leaf.id,
    leaf.title,
    leaf.plainText,
    leaf.contentMd,
    JSON.stringify(leaf.tags),
    leaf.status,
    leaf.createdBy,
    leaf.kind,
    leaf.widgetCode,
    JSON.stringify(leaf.widgetData),
    leaf.createdAt,
    leaf.updatedAt,
    leaf.deletedAtHlc
  );
  if (leaf.deletedAtHlc === null) {
    db.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)').run(
      leaf.id,
      tokenizeForFts(leaf.title),
      tokenizeForFts(leaf.plainText)
    );
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, intervalMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('vaultMirror helpers', () => {
  it('serializes UTF-8 YAML frontmatter with escaping and trailing newline', () => {
    const leaf = makeLeaf({
      id: 'leaf-12345678',
      title: 'Note "A" \\ B',
      status: 'draft',
      tags: ['alpha', 'beta'],
      contentMd: '# Heading\r\n\r\nBody with --- line\r\n'
    });
    const out = serializeLeafToMirrorMarkdown(leaf);
    expect(out).toBe(
      [
        '---',
        'cure_id: "leaf-12345678"',
        'title: "Note \\"A\\" \\\\ B"',
        'status: "draft"',
        'tags: ["alpha", "beta"]',
        'updated_at: "2026-06-15T08:30:00.000Z"',
        '---',
        '',
        '# Heading',
        '',
        'Body with --- line',
        ''
      ].join('\n')
    );
    expect(parseMirrorMarkdown(out)).toEqual({
      cureId: 'leaf-12345678',
      body: '# Heading\n\nBody with --- line'
    });
  });

  it('handles empty body, BOM, CRLF, quoted/unquoted cure_id, and missing frontmatter', () => {
    const empty = serializeLeafToMirrorMarkdown(makeLeaf({ id: 'leaf-empty', contentMd: '' }));
    expect(parseMirrorMarkdown(empty)).toEqual({ cureId: 'leaf-empty', body: '' });

    expect(
      parseMirrorMarkdown('\uFEFF---\r\ncure_id: \'leaf-single\'\r\n---\r\n\r\nLine 1\r\nLine 2\r\n')
    ).toEqual({ cureId: 'leaf-single', body: 'Line 1\nLine 2' });

    expect(parseMirrorMarkdown('---\ncure_id: leaf-bare\n---\n  Hello  \n')).toEqual({
      cureId: 'leaf-bare',
      body: 'Hello'
    });

    expect(parseMirrorMarkdown('---\ntitle: "No ID"\n---\nKeep body')).toEqual({
      cureId: null,
      body: 'Keep body'
    });

    expect(parseMirrorMarkdown('---\ncure_id: ""\n---\nKeep body')).toEqual({
      cureId: null,
      body: 'Keep body'
    });

    expect(parseMirrorMarkdown('Plain\r\n\r\n---\r\n\r\nText')).toEqual({
      cureId: null,
      body: 'Plain\n\n---\n\nText'
    });
  });
});

describe('VaultMirrorManager', () => {
  const tmpDirs: string[] = [];
  const managers: VaultMirrorManager[] = [];
  const dbs: DatabaseSync[] = [];

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-mirror-test-'));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const m of managers.splice(0)) m.stop();
    for (const d of dbs.splice(0)) d.close();
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exports active leaves and desks, skips unchanged writes, and cleans only stale Cure files', async () => {
    const { db, pool } = createTestDb();
    dbs.push(db);
    const dir = makeTmpDir();
    const leavesDir = path.join(dir, 'leaves');
    const desksDir = path.join(dir, 'desks');
    fs.mkdirSync(leavesDir, { recursive: true });
    fs.mkdirSync(desksDir, { recursive: true });

    // Pre-existing user files (must NEVER be deleted)
    fs.writeFileSync(path.join(leavesDir, 'user-note.md'), '# My personal note\n', 'utf8');
    fs.writeFileSync(
      path.join(leavesDir, 'user-frontmatter.md'),
      '---\ntitle: "Custom"\n---\nUntouched\n',
      'utf8'
    );
    fs.writeFileSync(path.join(desksDir, 'user-board.canvas'), JSON.stringify({ nodes: [], edges: [] }), 'utf8');

    // Pre-existing stale Cure-managed files from a prior session (must be deleted)
    fs.writeFileSync(
      path.join(leavesDir, 'Old--deadbeef.md'),
      '---\ncure_id: "leaf-deadbeef"\ntitle: "Old"\n---\nDeleted leaf\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(desksDir, 'OldDesk--cafebabe.canvas'),
      JSON.stringify({ cureVersion: 1, desk: { id: 'desk-cafebabe', title: 'OldDesk' }, nodes: [], edges: [] }),
      'utf8'
    );

    const activeLeaf = makeLeaf({ id: 'leaf-00001111', title: 'First Note', contentMd: '# First Note\n\nBody' });
    const deletedLeaf = makeLeaf({
      id: 'leaf-00002222',
      title: 'Deleted',
      deletedAtHlc: '1700000000000:0000:node'
    });
    const activeDesk = makeDesk({ id: 'desk-0000aaaa', title: 'Research' });
    const deletedDesk = makeDesk({
      id: 'desk-0000bbbb',
      title: 'Old Research',
      deletedAtHlc: '1700000000000:0000:node'
    });

    let snapshot = makeSnapshot([activeLeaf, deletedLeaf], [activeDesk, deletedDesk]);
    const manager = new VaultMirrorManager({
      loadSnapshot: async () => snapshot,
      getPool: () => pool,
      onExternalChange: () => {}
    });
    managers.push(manager);

    const status = await manager.start(dir);
    expect(status.enabled).toBe(true);
    expect(status.dir).toBe(path.resolve(dir));
    expect(status.leafCount).toBe(1);
    expect(status.deskCount).toBe(1);
    expect(status.lastSyncedAt).toBeTypeOf('number');
    expect(status.lastError).toBeNull();

    const expectedLeafPath = path.join(leavesDir, sanitizeFilename('First Note--00001111', 'md', 110));
    const expectedDeskPath = path.join(desksDir, sanitizeFilename('Research--0000aaaa', 'canvas', 110));
    expect(fs.existsSync(expectedLeafPath)).toBe(true);
    expect(fs.existsSync(expectedDeskPath)).toBe(true);
    expect(fs.existsSync(path.join(leavesDir, 'Old--deadbeef.md'))).toBe(false);
    expect(fs.existsSync(path.join(desksDir, 'OldDesk--cafebabe.canvas'))).toBe(false);
    expect(fs.existsSync(path.join(leavesDir, 'user-note.md'))).toBe(true);
    expect(fs.existsSync(path.join(leavesDir, 'user-frontmatter.md'))).toBe(true);
    expect(fs.existsSync(path.join(desksDir, 'user-board.canvas'))).toBe(true);

    // Backdate mtime and verify unchanged syncAllToDisk does not rewrite files
    const past = new Date('2025-01-01T00:00:00.000Z');
    fs.utimesSync(expectedLeafPath, past, past);
    fs.utimesSync(expectedDeskPath, past, past);
    await manager.syncAllToDisk();
    expect(fs.statSync(expectedLeafPath).mtimeMs).toBe(past.getTime());
    expect(fs.statSync(expectedDeskPath).mtimeMs).toBe(past.getTime());

    // Rename leaf and desk -> old managed files removed, new files created
    snapshot = makeSnapshot(
      [makeLeaf({ id: 'leaf-00001111', title: 'Renamed Note', contentMd: '# Renamed Note\n\nBody' })],
      [makeDesk({ id: 'desk-0000aaaa', title: 'Archive' })]
    );
    await manager.syncAllToDisk();
    const renamedLeafPath = path.join(leavesDir, sanitizeFilename('Renamed Note--00001111', 'md', 110));
    const renamedDeskPath = path.join(desksDir, sanitizeFilename('Archive--0000aaaa', 'canvas', 110));
    expect(fs.existsSync(expectedLeafPath)).toBe(false);
    expect(fs.existsSync(expectedDeskPath)).toBe(false);
    expect(fs.existsSync(renamedLeafPath)).toBe(true);
    expect(fs.existsSync(renamedDeskPath)).toBe(true);

    // Case-only rename must not delete the file on case-insensitive filesystems
    snapshot = makeSnapshot(
      [makeLeaf({ id: 'leaf-00001111', title: 'renamed note', contentMd: '# renamed note\n\nBody' })],
      []
    );
    await manager.syncAllToDisk();
    expect(fs.existsSync(path.join(leavesDir, sanitizeFilename('renamed note--00001111', 'md', 110)))).toBe(true);
    expect(fs.existsSync(renamedDeskPath)).toBe(false);
    expect(fs.existsSync(path.join(leavesDir, 'user-note.md'))).toBe(true);
  });

  it('ingests external edits into SQLite, clears yjs_updates, updates FTS/clocks/outbox, and suppresses echoes', async () => {
    const { db, pool } = createTestDb();
    dbs.push(db);
    const dir = makeTmpDir();

    const leaf = makeLeaf({
      id: 'leaf-abcdef12',
      title: '初始标题',
      plainText: '初始标题\n旧内容',
      contentMd: '# 初始标题\n\n旧内容'
    });
    const deletedLeaf = makeLeaf({
      id: 'leaf-deleted1',
      title: 'Removed',
      contentMd: 'Gone',
      deletedAtHlc: '1700000000000:0000:node'
    });
    insertLeaf(db, leaf);
    insertLeaf(db, deletedLeaf);
    db.prepare('INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)').run(
      leaf.id,
      Buffer.from([1, 2, 3]),
      'op-seed',
      leaf.updatedAt
    );

    const onExternalChange = vi.fn();
    const manager = new VaultMirrorManager({
      loadSnapshot: async () => makeSnapshot([leaf, deletedLeaf]),
      getPool: () => pool,
      onExternalChange
    });
    managers.push(manager);

    await manager.start(dir);
    const fileName = sanitizeFilename('初始标题--abcdef12', 'md', 110);
    const filePath = path.join(dir, 'leaves', fileName);

    // Immediate change event for our own export -> echo suppressed
    await manager.handleExternalFileChange(fileName);
    expect(onExternalChange).not.toHaveBeenCalled();

    // Unrelated, traversal, missing, deleted, unknown, and CRLF-identical saves -> ignored
    fs.writeFileSync(path.join(dir, 'leaves', 'plain.md'), '# Unrelated\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'leaves', 'deleted.md'),
      '---\ncure_id: "leaf-deleted1"\n---\nShould not revive\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'leaves', 'unknown.md'),
      '---\ncure_id: "leaf-missing"\n---\nNope\n',
      'utf8'
    );
    await manager.handleExternalFileChange('plain.md');
    await manager.handleExternalFileChange('deleted.md');
    await manager.handleExternalFileChange('unknown.md');
    await manager.handleExternalFileChange('does-not-exist.md');
    await manager.handleExternalFileChange('../escape.md');
    expect(onExternalChange).not.toHaveBeenCalled();

    // Same body saved with CRLF -> ignored without bumping DB
    const crlfSame = fs.readFileSync(filePath, 'utf8').replace(/\n/g, '\r\n');
    fs.writeFileSync(filePath, crlfSame, 'utf8');
    await manager.handleExternalFileChange(fileName);
    expect(onExternalChange).not.toHaveBeenCalled();

    // Real external edit
    const edited = [
      '---',
      'cure_id: "leaf-abcdef12"',
      'title: "初始标题"',
      '---',
      '',
      '# 新标题',
      '',
      '这是来自外部编辑器的量子段落。'
    ].join('\r\n');
    fs.writeFileSync(filePath, edited, 'utf8');
    await manager.handleExternalFileChange(fileName);

    expect(onExternalChange).toHaveBeenCalledTimes(1);

    const row = db
      .prepare('SELECT title, plain_text, content_md, updated_at FROM leaves WHERE id = ?')
      .get(leaf.id) as { title: string; plain_text: string; content_md: string; updated_at: number };
    expect(row.title).toBe('新标题');
    expect(row.content_md).toBe('# 新标题\n\n这是来自外部编辑器的量子段落。');
    expect(row.plain_text).toContain('量子段落');
    expect(row.updated_at).toBeGreaterThanOrEqual(leaf.updatedAt);

    const yjsCount = db.prepare('SELECT COUNT(*) AS cnt FROM yjs_updates WHERE leaf_id = ?').get(leaf.id) as {
      cnt: number;
    };
    expect(yjsCount.cnt).toBe(2);

    const ftsQuery = buildFtsMatchQuery('量子');
    expect(ftsQuery).not.toBeNull();
    const ftsHits = db.prepare('SELECT leaf_id FROM search_fts WHERE search_fts MATCH ?').all(ftsQuery!) as Array<{
      leaf_id: string;
    }>;
    expect(ftsHits.map((h) => h.leaf_id)).toEqual([leaf.id]);
    const ftsMapCnt = db.prepare('SELECT COUNT(*) AS cnt FROM search_fts_map WHERE leaf_id = ?').get(leaf.id) as {
      cnt: number;
    };
    expect(ftsMapCnt.cnt).toBe(1);

    const clocks = db
      .prepare('SELECT field, hlc FROM field_clocks WHERE entity_type = ? AND entity_id = ? ORDER BY field')
      .all('leaf', leaf.id) as Array<{ field: string; hlc: string }>;
    expect(clocks.map((c) => c.field)).toEqual(['contentMd', 'plainText', 'title', 'updatedAt']);
    for (const c of clocks) {
      expect(c.hlc.endsWith(':mirror')).toBe(true);
    }

    const outbox = db
      .prepare('SELECT kind, encryption_mode, entity_type, entity_id, payload FROM sync_outbox ORDER BY id ASC')
      .all() as Array<{
      kind: string;
      encryption_mode: string;
      entity_type: string;
      entity_id: string;
      payload: Uint8Array;
    }>;
    expect(outbox).toHaveLength(5);
    expect(outbox[0]?.kind).toBe('yjs_update');
    expect(outbox[0]?.entity_type).toBe('leaf');
    expect(outbox[0]?.entity_id).toBe(leaf.id);
    const decoded = outbox.slice(1).map((entry) => {
      expect(entry.kind).toBe('field');
      expect(entry.encryption_mode).toBe('none');
      expect(entry.entity_type).toBe('leaf');
      expect(entry.entity_id).toBe(leaf.id);
      return JSON.parse(Buffer.from(entry.payload).toString('utf8')) as { field: string; value: unknown };
    });
    expect(decoded).toEqual([
      { field: 'title', value: '新标题' },
      { field: 'plainText', value: row.plain_text },
      { field: 'contentMd', value: '# 新标题\n\n这是来自外部编辑器的量子段落。' },
      { field: 'updatedAt', value: row.updated_at }
    ]);

    // Duplicate event for the exact same edited file -> suppressed
    await manager.handleExternalFileChange(fileName);
    expect(onExternalChange).toHaveBeenCalledTimes(1);
    const outboxCount = db.prepare('SELECT COUNT(*) AS cnt FROM sync_outbox').get() as { cnt: number };
    expect(outboxCount.cnt).toBe(5);
  });

  it('watches live filesystem edits, handles stop(), and reports errors cleanly', async () => {
    const { db, pool } = createTestDb();
    dbs.push(db);
    const dir = makeTmpDir();

    const leaf = makeLeaf({ id: 'leaf-watch001', title: 'Watch Me', contentMd: '# Watch Me\n\nBefore' });
    insertLeaf(db, leaf);

    const onExternalChange = vi.fn();
    let shouldFailSnapshot = false;
    const manager = new VaultMirrorManager({
      loadSnapshot: async () => {
        if (shouldFailSnapshot) throw new Error('snapshot boom');
        return makeSnapshot([leaf]);
      },
      getPool: () => pool,
      onExternalChange
    });
    managers.push(manager);

    const emptyStatus = await manager.start('   ');
    expect(emptyStatus.enabled).toBe(false);
    expect(emptyStatus.lastError).toBeTruthy();

    await manager.start(dir);
    const filePath = path.join(dir, 'leaves', sanitizeFilename('Watch Me--watch001', 'md', 110));
    fs.writeFileSync(filePath, '---\ncure_id: "leaf-watch001"\n---\n\n# Watch Me\n\nAfter\n', 'utf8');

    await waitFor(() => onExternalChange.mock.calls.length === 1);
    const updated = db.prepare('SELECT content_md FROM leaves WHERE id = ?').get(leaf.id) as { content_md: string };
    expect(updated.content_md).toBe('# Watch Me\n\nAfter');

    // Sync error is captured without throwing
    shouldFailSnapshot = true;
    const errStatus = await manager.syncAllToDisk();
    expect(errStatus.lastError).toBe('snapshot boom');

    // stop() disables and clears pending export timers
    shouldFailSnapshot = false;
    manager.scheduleExport(50);
    manager.stop();
    const stopped = manager.getStatus();
    expect(stopped.enabled).toBe(false);
    expect(stopped.dir).toBeNull();

    fs.writeFileSync(filePath, '---\ncure_id: "leaf-watch001"\n---\n\n# Watch Me\n\nIgnored\n', 'utf8');
    await manager.handleExternalFileChange(path.basename(filePath));
    expect(onExternalChange).toHaveBeenCalledTimes(1);
  });

  it('disambiguates colliding long titles deterministically without overwriting', async () => {
    const { db, pool } = createTestDb();
    dbs.push(db);
    const dir = makeTmpDir();
    const longPrefix = 'A'.repeat(115);
    const leafA = makeLeaf({ id: 'leaf-1111aaaa', title: `${longPrefix}-1`, contentMd: 'First' });
    const leafB = makeLeaf({ id: 'leaf-2222bbbb', title: `${longPrefix}-2`, contentMd: 'Second' });

    const manager = new VaultMirrorManager({
      loadSnapshot: async () => makeSnapshot([leafA, leafB]),
      getPool: () => pool,
      onExternalChange: () => {}
    });
    managers.push(manager);

    const status = await manager.start(dir);
    expect(status.leafCount).toBe(2);
    const files = fs.readdirSync(path.join(dir, 'leaves')).filter((f) => f.endsWith('.md'));
    expect(files).toHaveLength(2);
    const ids = files
      .map((f) => parseMirrorMarkdown(fs.readFileSync(path.join(dir, 'leaves', f), 'utf8')).cureId)
      .sort();
    expect(ids).toEqual(['leaf-1111aaaa', 'leaf-2222bbbb']);
  });
});
