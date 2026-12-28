import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureCliSqliteSchema, runCliBackup, runCliRestoreBackup } from '../maintenanceCommands.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('v0.9.0 CLI Restore Path Isolation, Lock Detection & Stale Sync-Session Cleanup', { timeout: 25_000 }, () => {
  it('blocks sibling --db overwrite inside an existing cure.db folder, unlinks stale cure-sync-session.bin on live-vault restore, and restores custom --db filenames cleanly', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-v090-cli-res-'));
    tempDirs.push(root);

    const userDataDir = path.join(root, 'userData');
    const vaultDir = path.join(userDataDir, 'vault');
    const dbPath = path.join(vaultDir, 'cure.db');
    const db = ensureCliSqliteSchema(dbPath);
    const now = Date.now();
    db.prepare(
      `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
       VALUES ('desk-cli-1', '命令行主权测试板', 'spatial', NULL, '{}', ?, ?, NULL)`
    ).run(now, now);
    db.close();

    const bakPath = path.join(root, 'cli-sovereign.curebak');
    const passphrase = 'cli-restore-passphrase';
    await runCliBackup({ outPath: bakPath, dbPath, passphrase, pbkdf2Iterations: 12_000 });

    // 1) Passing `--db <vaultDirWithCureDb>/sibling.db` MUST refuse to clobber shared `blobs/` & `history/`
    await expect(
      runCliRestoreBackup({
        archivePath: bakPath,
        dbPath: path.join(vaultDir, 'sibling-copy.db'),
        passphrase,
        skipLiveBridgeCheck: true
      })
    ).rejects.toThrow(/独立的空文库目录/);

    // 2) Live-vault restore unlinks stale `cure-sync-session.bin` and seeds fresh `device_id` in `vault_meta`
    const staleSessionFile = path.join(userDataDir, 'cure-sync-session.bin');
    fs.writeFileSync(staleSessionFile, 'stale-jwt-session', 'utf8');
    await runCliRestoreBackup({
      archivePath: bakPath,
      dbPath,
      passphrase,
      skipLiveBridgeCheck: true
    });
    expect(fs.existsSync(staleSessionFile)).toBe(false);
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const devId = checkDb
        .prepare("SELECT value FROM vault_meta WHERE key = 'device_id'")
        .get() as { value?: string } | undefined;
      expect(typeof devId?.value).toBe('string');
      expect((devId?.value ?? '').length).toBeGreaterThan(8);
    } finally {
      checkDb.close();
    }

    // 3) Restoring to an isolated `<customDir>/my-custom.db` honors the exact target filename
    const customDir = path.join(root, 'isolated-custom');
    const customRes = await runCliRestoreBackup({
      archivePath: bakPath,
      dbPath: path.join(customDir, 'my-custom.db'),
      passphrase,
      skipLiveBridgeCheck: true
    });
    expect(customRes.dbPath).toBe(path.join(customDir, 'my-custom.db'));
    expect(fs.existsSync(path.join(customDir, 'my-custom.db'))).toBe(true);
    expect(fs.existsSync(path.join(customDir, 'cure.db'))).toBe(false);
  });
});
