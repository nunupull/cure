/**
 * Account password rotation (`POST /v1/auth/password`), multi-epoch E2EE passphrase
 * rotation (`previousEpochs`), and vault sync/conflict diagnostics for `@cure/mobile` (`v0.7.0`).
 */

import {
  MobileCloudSyncClient,
  buildMobileE2eeConfig
} from '../sync/cloudSyncEngine';
import { offlineVaultCache } from '../sync/offlineVaultCache';
import type { MobileCachedSyncMeta, MobileState } from './mobileTransport';

export interface MobileSyncSecurityContext {
  get: () => MobileState;
  set: (partial: Partial<MobileState> | ((state: MobileState) => Partial<MobileState>)) => void;
  cloudClient: MobileCloudSyncClient;
  getCachedMeta: () => MobileCachedSyncMeta;
  runCloudSync: () => Promise<void>;
}

export function createMobileSyncSecurityActions(
  ctx: MobileSyncSecurityContext
): Pick<
  MobileState,
  'changeCloudPassword' | 'rotateActiveE2eePassphrase' | 'getSyncDiagnostics'
> {
  const { get, set, cloudClient, getCachedMeta, runCloudSync } = ctx;

  return {
    changeCloudPassword: async ({ currentPassword, newPassword }) => {
      const cur = get().cloudSession;
      if (!cur) return { ok: false, error: '当前未登录同步服务' };
      try {
        const updated = await cloudClient.changePassword(cur, currentPassword, newPassword);
        set({ cloudSession: updated });
        await offlineVaultCache.saveCloudSession(updated);
        cloudClient.connectStream(updated, () => void runCloudSync(), {
          getAccessToken: () => get().cloudSession?.accessToken ?? updated.accessToken,
          onSessionUpdated: (next) => {
            set({ cloudSession: next });
            void offlineVaultCache.saveCloudSession(next);
          }
        });
        get().showBanner({ message: '已修改登录密码并吊销其他设备旧会话' });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '修改密码失败' };
      }
    },

    rotateActiveE2eePassphrase: async ({
      newPassphrase,
      newSalt,
      previousPassphrase,
      previousSalt
    }) => {
      try {
        const s = get();
        const prior = s.cloudSession?.e2ee ?? s.webdavSession?.e2ee ?? s.s3Session?.e2ee;
        const nextE2ee = await buildMobileE2eeConfig(
          {
            enabled: true,
            passphrase: newPassphrase,
            salt: newSalt,
            previousPassphrase,
            previousSalt
          },
          prior
        );
        if (!nextE2ee) return { ok: false, error: '加密配置未生效' };
        const epochCount = 1 + (nextE2ee.previousEpochs?.length ?? 0);

        if (s.cloudSession) {
          const next = { ...s.cloudSession, e2ee: nextE2ee };
          set({ cloudSession: next });
          await offlineVaultCache.saveCloudSession(next);
        } else if (s.webdavSession) {
          const next = { ...s.webdavSession, e2ee: nextE2ee };
          set({ webdavSession: next });
          await offlineVaultCache.saveWebDavSession(next);
        } else if (s.s3Session) {
          const next = { ...s.s3Session, e2ee: nextE2ee };
          set({ s3Session: next });
          await offlineVaultCache.saveS3Session(next);
        } else {
          return { ok: false, error: '请先连接同步服务、WebDAV 或 S3' };
        }
        get().showBanner({
          message: `已轮换加密口令（保留 ${epochCount} 代密钥兼容历史数据）`
        });
        return { ok: true, keyId: nextE2ee.keyId, epochCount };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '轮换加密口令失败' };
      }
    },

    getSyncDiagnostics: async () => {
      const s = get();
      const meta = getCachedMeta();
      const activeE2ee = s.cloudSession?.e2ee ?? s.webdavSession?.e2ee ?? s.s3Session?.e2ee;
      const conflictLeaves: Array<{
        leafId: string;
        title: string;
        conflictCount: number;
        latestAt: number;
      }> = [];
      for (const leaf of s.leaves) {
        if (leaf.deletedAtHlc) continue;
        const revs = await offlineVaultCache.listRevisions(leaf.id, 'desc');
        const conflicts = revs.filter((r) => r.source === 'sync-conflict');
        if (conflicts.length > 0) {
          conflictLeaves.push({
            leafId: leaf.id,
            title: leaf.title || '未命名卡片',
            conflictCount: conflicts.length,
            latestAt: conflicts[0]!.createdAt
          });
        }
      }
      conflictLeaves.sort((a, b) => b.latestAt - a.latestAt);
      return {
        connectionMode: s.connectionMode,
        lastPulledSeq: meta.lastPulledSeq ?? 0,
        remoteCursor: meta.webdavCursor ?? meta.s3Cursor ?? null,
        pendingOutboxCount: s.pendingOutboxCount,
        e2eeEnabled: Boolean(activeE2ee?.enabled),
        e2eeKeyId: activeE2ee?.enabled ? activeE2ee.keyId : null,
        e2eeEpochCount: activeE2ee?.enabled ? 1 + (activeE2ee.previousEpochs?.length ?? 0) : 0,
        conflictLeaves
      };
    }
  };
}
