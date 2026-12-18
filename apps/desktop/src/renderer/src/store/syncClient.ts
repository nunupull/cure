/**
 * Client-side HLC field-level LWW + Yjs remote op applier, unified 2s auto-sync scheduler,
 * monotonic session generation cancellation, per-target DB isolation & SHA-256 attachment sync.
 */

import {
  SyncEngine,
  buildSyncTargetKey,
  createInitialAttachmentSyncState,
  normalizeServerOrigin,
  type AttachmentRef,
  type LocalSyncStore,
  type PullResponse,
  type PushResponse,
  type SequencedOp,
  type SyncState,
  type SyncTransport
} from '@cure/sync-protocol';
import type { CureDesktopApi } from '../../../shared/ipc';
import { desktopApi } from './api';
import { onOutboxEnqueued, useVaultStore } from './vaultStore';
import { ydocHub } from './ydocHub';

export interface SyncSession {
  serverUrl: string;
  username: string;
  userId?: string;
  vaultId: string;
  targetKey: string;
  accessToken: string;
  refreshToken: string;
}

export interface SyncControllerOptions {
  api?: CureDesktopApi;
  fetchImpl?: typeof fetch;
  autoSyncDelayMs?: number;
  enableWebSocket?: boolean;
  onSyncBootstrap?: () => Promise<void>;
}

export class SyncController {
  private readonly api: CureDesktopApi;
  private readonly fetchImpl: typeof fetch;
  private readonly autoSyncDelayMs: number;
  private readonly enableWebSocket: boolean;
  private readonly onSyncBootstrap: () => Promise<void>;

  private session: SyncSession | null = null;
  private engine: SyncEngine | null = null;
  private ws: WebSocket | null = null;
  private sessionGeneration = 0;
  private reconnectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private autoSyncTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private state: SyncState = {
    status: 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
    batchSize: 50,
    attachments: createInitialAttachmentSyncState()
  };
  private listeners = new Set<() => void>();

  constructor(opts: SyncControllerOptions = {}) {
    this.api = opts.api ?? desktopApi;
    this.fetchImpl = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.autoSyncDelayMs = opts.autoSyncDelayMs ?? 2000;
    this.enableWebSocket = opts.enableWebSocket ?? true;
    this.onSyncBootstrap = opts.onSyncBootstrap ?? (() => useVaultStore.getState().bootstrap());
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = (): SyncState => this.state;
  getSession = (): SyncSession | null => this.session;
  getGeneration = (): number => this.sessionGeneration;

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private clearAutoSyncTimer(): void {
    if (this.autoSyncTimer !== null) {
      globalThis.clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  }

  /**
   * Unified debounced auto-sync scheduler called whenever any local mutation
   * (desk rename, placement move, card body edit, source/PDF import, etc.) enqueues to outbox.
   */
  scheduleAutoSync = (delayMs = this.autoSyncDelayMs): void => {
    if (!this.session || !this.engine) return;
    this.clearAutoSyncTimer();
    const gen = this.sessionGeneration;
    const expectedTarget = this.session.targetKey;
    this.autoSyncTimer = globalThis.setTimeout(() => {
      this.autoSyncTimer = null;
      if (gen !== this.sessionGeneration || this.session?.targetKey !== expectedTarget) return;
      void this.syncNow();
    }, delayMs);
  };

  private abortCurrentSessionWork(): number {
    this.sessionGeneration += 1;
    this.clearAutoSyncTimer();
    this.disconnectWs();
    if (this.engine) {
      this.engine.cancel();
      this.engine = null;
    }
    return this.sessionGeneration;
  }

  async hydrate(): Promise<void> {
    try {
      const raw = await this.api.loadSyncSession();
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<SyncSession>;
      if (!parsed.serverUrl || !parsed.accessToken || !parsed.vaultId || !parsed.refreshToken) {
        return;
      }
      const gen = this.abortCurrentSessionWork();
      const base = normalizeServerOrigin(parsed.serverUrl);
      const targetKey =
        parsed.targetKey?.trim() ||
        buildSyncTargetKey({
          serverUrl: base,
          vaultId: parsed.vaultId,
          userId: parsed.userId ?? null
        });
      const switched = await this.api.switchSyncTarget({
        targetKey,
        serverUrl: base,
        vaultId: parsed.vaultId,
        migrateLocalData: false
      });
      if (gen !== this.sessionGeneration) return;
      if (switched.switchedDb) {
        await this.onSyncBootstrap();
      }
      if (gen !== this.sessionGeneration) return;
      this.session = {
        serverUrl: base,
        username: parsed.username ?? '',
        userId: parsed.userId,
        vaultId: parsed.vaultId,
        targetKey,
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken
      };
      this.initEngine(gen);
      this.connectWs(gen);
      this.emit();
      void this.syncNow();
    } catch {
      // ignore corrupted session
    }
  }

  async authenticate(params: {
    mode: 'login' | 'register';
    serverUrl: string;
    username: string;
    password: string;
    migrateLocalData?: boolean;
  }): Promise<void> {
    const gen = this.abortCurrentSessionWork();
    const base = normalizeServerOrigin(params.serverUrl);
    const meta = useVaultStore.getState().meta;
    const deviceId = meta?.deviceId ?? crypto.randomUUID();
    const platformName =
      typeof navigator !== 'undefined' && navigator.platform ? navigator.platform : 'PC';

    const res = await this.fetchImpl(`${base}/v1/auth/${params.mode}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: params.username.trim(),
        password: params.password,
        deviceId,
        deviceName: `Cure Desktop (${platformName})`
      })
    });
    if (gen !== this.sessionGeneration) return;

    const data = (await res.json()) as {
      accessToken?: string;
      refreshToken?: string;
      defaultVaultId?: string;
      user?: { id?: string; username: string };
      error?: string;
    };
    if (!res.ok || !data.accessToken || !data.refreshToken || !data.defaultVaultId) {
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }

    const userId = data.user?.id;
    const targetKey = buildSyncTargetKey({
      serverUrl: base,
      vaultId: data.defaultVaultId,
      userId: userId ?? null
    });

    await this.api.switchSyncTarget({
      targetKey,
      serverUrl: base,
      vaultId: data.defaultVaultId,
      migrateLocalData: params.migrateLocalData ?? false
    });
    if (gen !== this.sessionGeneration) return;

    await this.onSyncBootstrap();
    if (gen !== this.sessionGeneration) return;

    this.session = {
      serverUrl: base,
      username: data.user?.username ?? params.username.trim(),
      userId,
      vaultId: data.defaultVaultId,
      targetKey,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken
    };
    await this.api.saveSyncSession(JSON.stringify(this.session));
    this.initEngine(gen);
    this.connectWs(gen);
    this.emit();
    await this.syncNow();
  }

  async signOut(): Promise<void> {
    this.abortCurrentSessionWork();
    this.session = null;
    await this.api.saveSyncSession(null);
    await this.api.updateVaultMeta({ syncEnabled: false });
    const pendingCount = await this.api.countOutbox().catch(() => 0);
    useVaultStore.setState((cur) => ({
      outboxCount: pendingCount,
      meta: cur.meta ? { ...cur.meta, syncEnabled: false } : cur.meta
    }));
    this.state = {
      status: 'idle',
      pendingCount,
      lastSyncedAt: null,
      lastError: null,
      batchSize: 50,
      attachments: createInitialAttachmentSyncState()
    };
    this.emit();
  }

  private async refreshAccessToken(expectedGen: number): Promise<boolean> {
    if (!this.session || expectedGen !== this.sessionGeneration) return false;
    try {
      const res = await this.fetchImpl(`${this.session.serverUrl}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: this.session.refreshToken })
      });
      if (!res.ok || expectedGen !== this.sessionGeneration || !this.session) return false;
      const data = (await res.json()) as { accessToken?: string; refreshToken?: string };
      if (!data.accessToken || !data.refreshToken) return false;
      this.session = {
        ...this.session,
        accessToken: data.accessToken,
        refreshToken: data.refreshToken
      };
      await this.api.saveSyncSession(JSON.stringify(this.session));
      return true;
    } catch {
      return false;
    }
  }

  private async authedFetch(
    path: string,
    init: RequestInit,
    expectedGen: number
  ): Promise<Response> {
    if (!this.session || expectedGen !== this.sessionGeneration) {
      throw new Error('sync_session_aborted');
    }
    const baseUrl = this.session.serverUrl;
    const run = (token: string) =>
      this.fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${token}`
        }
      });
    let res = await run(this.session.accessToken);
    if (
      res.status === 401 &&
      expectedGen === this.sessionGeneration &&
      (await this.refreshAccessToken(expectedGen)) &&
      this.session
    ) {
      res = await run(this.session.accessToken);
    }
    return res;
  }

  private initEngine(gen: number): void {
    if (!this.session || gen !== this.sessionGeneration) return;
    const boundSession = this.session;
    const targetKey = boundSession.targetKey;
    const deviceId = useVaultStore.getState().meta?.deviceId ?? 'local';

    const ensureActiveSession = (): void => {
      if (gen !== this.sessionGeneration || !this.session || this.session.targetKey !== targetKey) {
        throw new Error('sync_session_aborted');
      }
    };

    let downloadedAnyBlobs = false;

    const transport: SyncTransport = {
      push: async (vaultId, devId, ops, signal): Promise<PushResponse> => {
        ensureActiveSession();
        const res = await this.authedFetch(
          `/v1/vaults/${encodeURIComponent(vaultId)}/push`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: devId, ops }),
            signal
          },
          gen
        );
        ensureActiveSession();
        if (!res.ok) throw new Error(`push failed (${res.status})`);
        return (await res.json()) as PushResponse;
      },
      pull: async (vaultId, sinceSeq, limit, signal): Promise<PullResponse> => {
        ensureActiveSession();
        const res = await this.authedFetch(
          `/v1/vaults/${encodeURIComponent(vaultId)}/pull?sinceSeq=${sinceSeq}&limit=${limit}`,
          { method: 'GET', signal },
          gen
        );
        ensureActiveSession();
        if (!res.ok) throw new Error(`pull failed (${res.status})`);
        return (await res.json()) as PullResponse;
      },
      uploadAttachment: async (vaultId, attachment: AttachmentRef): Promise<void> => {
        ensureActiveSession();
        let res = await this.api.uploadBlobToServer({
          serverUrl: this.session!.serverUrl,
          vaultId,
          blobId: attachment.blobId,
          mime: attachment.mime,
          accessToken: this.session!.accessToken
        });
        if (
          res.status === 401 &&
          gen === this.sessionGeneration &&
          (await this.refreshAccessToken(gen)) &&
          this.session
        ) {
          res = await this.api.uploadBlobToServer({
            serverUrl: this.session.serverUrl,
            vaultId,
            blobId: attachment.blobId,
            mime: attachment.mime,
            accessToken: this.session.accessToken
          });
        }
        ensureActiveSession();
        if (!res.ok) {
          throw new Error(res.error ?? `附件上传失败 (${res.status})`);
        }
      },
      downloadAttachment: async (vaultId, attachment: AttachmentRef): Promise<void> => {
        ensureActiveSession();
        let res = await this.api.downloadBlobFromServer({
          serverUrl: this.session!.serverUrl,
          vaultId,
          blobId: attachment.blobId,
          mime: attachment.mime,
          filename: attachment.filename,
          accessToken: this.session!.accessToken
        });
        if (
          res.status === 401 &&
          gen === this.sessionGeneration &&
          (await this.refreshAccessToken(gen)) &&
          this.session
        ) {
          res = await this.api.downloadBlobFromServer({
            serverUrl: this.session.serverUrl,
            vaultId,
            blobId: attachment.blobId,
            mime: attachment.mime,
            filename: attachment.filename,
            accessToken: this.session.accessToken
          });
        }
        ensureActiveSession();
        if (!res.ok) {
          throw new Error(res.error ?? `附件下载失败 (${res.status})`);
        }
        downloadedAnyBlobs = true;
      }
    };

    const store: LocalSyncStore = {
      getLastPulledSeq: async () => {
        ensureActiveSession();
        return this.api.getSyncCursor(targetKey);
      },
      setLastPulledSeq: async (seq) => {
        ensureActiveSession();
        await this.api.setSyncCursor({
          targetKey,
          serverUrl: boundSession.serverUrl,
          vaultId: boundSession.vaultId,
          seq
        });
        if (gen === this.sessionGeneration && this.session?.targetKey === targetKey) {
          useVaultStore.setState((cur) => ({
            meta: cur.meta ? { ...cur.meta, lastPulledSeq: seq } : cur.meta
          }));
        }
      },
      peekOutbox: (limit) => {
        ensureActiveSession();
        return this.api.peekOutbox(limit, targetKey);
      },
      countOutbox: () => {
        ensureActiveSession();
        return this.api.countOutbox(targetKey);
      },
      removeOutbox: (ids) => {
        ensureActiveSession();
        return this.api.removeOutbox(ids, targetKey);
      },
      applyRemoteOps: async (ops: SequencedOp[]) => {
        ensureActiveSession();
        const { applied } = await this.api.applyRemoteOps(ops);
        if (gen !== this.sessionGeneration || this.session?.targetKey !== targetKey) return;
        for (const op of ops) {
          if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
            ydocHub.applyRemoteUpdate(op.entityId, op.payload);
          }
        }
        if (applied > 0) {
          await this.onSyncBootstrap();
        }
      },
      listPendingUploads: () => {
        ensureActiveSession();
        return this.api.listPendingBlobUploads();
      },
      listMissingDownloads: async () => {
        ensureActiveSession();
        const list = await this.api.listMissingBlobDownloads();
        if (list.length === 0 && downloadedAnyBlobs) {
          downloadedAnyBlobs = false;
          await this.onSyncBootstrap();
        }
        return list;
      }
    };

    const engine = new SyncEngine(boundSession.vaultId, deviceId, transport, store);
    this.engine = engine;
    engine.subscribe((next) => {
      if (gen !== this.sessionGeneration || this.engine !== engine) return;
      this.state = next;
      useVaultStore.setState({ outboxCount: next.pendingCount });
      this.emit();
    });
  }

  private connectWs(gen: number): void {
    this.disconnectWs();
    if (!this.enableWebSocket || !this.session || gen !== this.sessionGeneration) return;
    if (typeof WebSocket === 'undefined') return;
    const wsBase = this.session.serverUrl.replace(/^http/i, 'ws');
    const targetKey = this.session.targetKey;
    const url = `${wsBase}/v1/vaults/${encodeURIComponent(this.session.vaultId)}/stream?token=${encodeURIComponent(this.session.accessToken)}`;
    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onmessage = (ev) => {
        if (gen !== this.sessionGeneration || this.session?.targetKey !== targetKey) return;
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; latestSeq?: number };
          if (msg.type === 'seq') {
            void this.api.getSyncCursor(targetKey).then((cur) => {
              if (
                gen === this.sessionGeneration &&
                this.session?.targetKey === targetKey &&
                (msg.latestSeq ?? 0) > cur
              ) {
                void this.syncNow();
              }
            });
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (!this.session || gen !== this.sessionGeneration) return;
        this.reconnectTimer = globalThis.setTimeout(() => this.connectWs(gen), 5000);
      };
      ws.onerror = () => ws.close();
    } catch {
      // fallback to manual/periodic sync
    }
  }

  private disconnectWs(): void {
    if (this.reconnectTimer !== null) {
      globalThis.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  async syncNow(): Promise<void> {
    this.clearAutoSyncTimer();
    if (!this.engine || !this.session) return;
    await this.engine.syncNow();
  }
}

export const syncController = new SyncController();

// Wire unified 2s debounced auto-sync to every outbox-enqueuing vaultStore mutation
onOutboxEnqueued(() => {
  syncController.scheduleAutoSync();
});
