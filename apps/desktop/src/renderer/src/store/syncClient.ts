/**
 * Client-side HLC field-level LWW + Yjs remote op applier & HTTP/WebSocket sync connector.
 */

import { SyncEngine, type LocalSyncStore, type PullResponse, type PushResponse, type SequencedOp, type SyncState, type SyncTransport } from '@cure/sync-protocol';
import { desktopApi } from './api';
import { useVaultStore } from './vaultStore';
import { ydocHub } from './ydocHub';

export interface SyncSession {
  serverUrl: string;
  username: string;
  vaultId: string;
  accessToken: string;
  refreshToken: string;
}

class SyncController {
  private session: SyncSession | null = null;
  private engine: SyncEngine | null = null;
  private ws: WebSocket | null = null;
  private state: SyncState = {
    status: 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
    batchSize: 50
  };
  private listeners = new Set<() => void>();
  private reconnectTimer: number | null = null;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = (): SyncState => this.state;
  getSession = (): SyncSession | null => this.session;

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  async hydrate(): Promise<void> {
    try {
      const raw = await desktopApi.loadSyncSession();
      if (!raw) return;
      const parsed = JSON.parse(raw) as SyncSession;
      if (parsed.serverUrl && parsed.accessToken && parsed.vaultId) {
        this.session = parsed;
        this.initEngine();
        this.connectWs();
        this.emit();
        void this.syncNow();
      }
    } catch {
      // ignore corrupted session
    }
  }

  private normalizeUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '');
  }

  async authenticate(params: {
    mode: 'login' | 'register';
    serverUrl: string;
    username: string;
    password: string;
  }): Promise<void> {
    const base = this.normalizeUrl(params.serverUrl);
    const meta = useVaultStore.getState().meta;
    const deviceId = meta?.deviceId ?? crypto.randomUUID();
    const res = await fetch(`${base}/v1/auth/${params.mode}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: params.username.trim(),
        password: params.password,
        deviceId,
        deviceName: `Cure Desktop (${navigator.platform || 'PC'})`
      })
    });
    const data = (await res.json()) as {
      accessToken?: string;
      refreshToken?: string;
      defaultVaultId?: string;
      user?: { username: string };
      error?: string;
    };
    if (!res.ok || !data.accessToken || !data.refreshToken || !data.defaultVaultId) {
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }
    this.session = {
      serverUrl: base,
      username: data.user?.username ?? params.username.trim(),
      vaultId: data.defaultVaultId,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken
    };
    await desktopApi.saveSyncSession(JSON.stringify(this.session));
    await useVaultStore.getState().updateSyncSettings({ serverUrl: base, syncEnabled: true });
    this.initEngine();
    this.connectWs();
    this.emit();
    await this.syncNow();
  }

  async signOut(): Promise<void> {
    this.disconnectWs();
    this.session = null;
    this.engine = null;
    this.state = { ...this.state, status: 'idle', lastError: null };
    await desktopApi.saveSyncSession(null);
    await useVaultStore.getState().updateSyncSettings({ syncEnabled: false });
    this.emit();
  }

  private async refreshAccessToken(): Promise<boolean> {
    if (!this.session) return false;
    try {
      const res = await fetch(`${this.session.serverUrl}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: this.session.refreshToken })
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { accessToken?: string; refreshToken?: string };
      if (!data.accessToken || !data.refreshToken) return false;
      this.session = {
        ...this.session,
        accessToken: data.accessToken,
        refreshToken: data.refreshToken
      };
      await desktopApi.saveSyncSession(JSON.stringify(this.session));
      return true;
    } catch {
      return false;
    }
  }

  private async authedFetch(path: string, init: RequestInit): Promise<Response> {
    if (!this.session) throw new Error('未登录同步服务器');
    const run = (token: string) =>
      fetch(`${this.session!.serverUrl}${path}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${token}`
        }
      });
    let res = await run(this.session.accessToken);
    if (res.status === 401 && (await this.refreshAccessToken())) {
      res = await run(this.session.accessToken);
    }
    return res;
  }

  private initEngine(): void {
    if (!this.session) return;
    const deviceId = useVaultStore.getState().meta?.deviceId ?? 'local';
    const transport: SyncTransport = {
      push: async (vaultId, devId, ops): Promise<PushResponse> => {
        const res = await this.authedFetch(`/v1/vaults/${encodeURIComponent(vaultId)}/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: devId, ops })
        });
        if (!res.ok) throw new Error(`push failed (${res.status})`);
        return (await res.json()) as PushResponse;
      },
      pull: async (vaultId, sinceSeq, limit): Promise<PullResponse> => {
        const res = await this.authedFetch(
          `/v1/vaults/${encodeURIComponent(vaultId)}/pull?sinceSeq=${sinceSeq}&limit=${limit}`,
          { method: 'GET' }
        );
        if (!res.ok) throw new Error(`pull failed (${res.status})`);
        return (await res.json()) as PullResponse;
      }
    };

    const store: LocalSyncStore = {
      getLastPulledSeq: async () => useVaultStore.getState().meta?.lastPulledSeq ?? 0,
      setLastPulledSeq: async (seq) => {
        await desktopApi.updateVaultMeta({ lastPulledSeq: seq });
        useVaultStore.setState((cur) => ({
          meta: cur.meta ? { ...cur.meta, lastPulledSeq: seq } : cur.meta
        }));
      },
      peekOutbox: (limit) => desktopApi.peekOutbox(limit),
      countOutbox: () => desktopApi.countOutbox(),
      removeOutbox: (ids) => desktopApi.removeOutbox(ids),
      applyRemoteOps: async (ops: SequencedOp[]) => {
        const { applied } = await desktopApi.applyRemoteOps(ops);
        for (const op of ops) {
          if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
            ydocHub.applyRemoteUpdate(op.entityId, op.payload);
          }
        }
        if (applied > 0) {
          await useVaultStore.getState().bootstrap();
        }
      }
    };

    this.engine = new SyncEngine(this.session.vaultId, deviceId, transport, store);
    this.engine.subscribe((next) => {
      this.state = next;
      useVaultStore.setState({ outboxCount: next.pendingCount });
      this.emit();
    });
  }

  private connectWs(): void {
    this.disconnectWs();
    if (!this.session) return;
    const wsBase = this.session.serverUrl.replace(/^http/i, 'ws');
    const url = `${wsBase}/v1/vaults/${encodeURIComponent(this.session.vaultId)}/stream?token=${encodeURIComponent(this.session.accessToken)}`;
    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; latestSeq?: number };
          if (msg.type === 'seq') {
            const cur = useVaultStore.getState().meta?.lastPulledSeq ?? 0;
            if ((msg.latestSeq ?? 0) > cur) {
              void this.syncNow();
            }
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (!this.session) return;
        this.reconnectTimer = window.setTimeout(() => this.connectWs(), 5000);
      };
      ws.onerror = () => ws.close();
    } catch {
      // fallback to manual/periodic sync
    }
  }

  private disconnectWs(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  async syncNow(): Promise<void> {
    if (!this.engine) return;
    await this.engine.syncNow();
  }
}

export const syncController = new SyncController();
