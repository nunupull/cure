/**
 * Shared resilient WebSocket wakeup client (`VaultStreamClient`) for Desktop & Mobile:
 * - Connects to `/v1/ws?vaultId=...&token=...` (or `/v1/vaults/:id/stream`)
 * - Sends `25s` `{ type: 'ping' }` heartbeats & cycles silent dead-proxy sockets
 * - Handles `4001` expired-JWT closes via `onAuthRefresh()` with anti-loop guard on revoked devices
 * - Supports jittered `1s -> 30s` backoff, `pause()`/`resume()`, and instant `onOnline()` reconnect.
 */

import { normalizeCureServerUrl } from './contracts';

export interface VaultWebSocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface VaultStreamSeqEvent { vaultId: string; latestSeq: number; }

export interface VaultStreamClientOptions {
  serverUrl: string;
  vaultId: string;
  getAccessToken: () => string | null;
  onSeqWakeup: (event: VaultStreamSeqEvent) => void;
  onAuthRefresh?: () => Promise<boolean | string | null>;
  onStateChange?: (connected: boolean) => void;
  pathStyle?: 'ws' | 'vault-stream';
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  randomFn?: () => number;
  webSocketFactory?: (url: string) => VaultWebSocketLike;
}

const WS_READY_OPEN = 1;

export function buildVaultStreamWsUrl(params: {
  serverUrl: string; vaultId: string; accessToken: string; pathStyle?: 'ws' | 'vault-stream';
}): string {
  const wsBase = normalizeCureServerUrl(params.serverUrl).replace(/^http/i, 'ws');
  const encVault = encodeURIComponent(params.vaultId.trim());
  const encToken = encodeURIComponent(params.accessToken.trim());
  return params.pathStyle === 'vault-stream'
    ? `${wsBase}/v1/vaults/${encVault}/stream?token=${encToken}`
    : `${wsBase}/v1/ws?vaultId=${encVault}&token=${encToken}`;
}

export class VaultStreamClient {
  private readonly opts: VaultStreamClientOptions;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly randomFn: () => number;

  private ws: VaultWebSocketLike | null = null;
  private started = false;
  private paused = false;
  private connected = false;
  private generation = 0;
  private attempt = 0;
  private consecutiveAuthFailures = 0;
  private awaitingPongSince: number | null = null;
  private refreshedOverrideToken: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: VaultStreamClientOptions) {
    this.opts = opts;
    this.heartbeatIntervalMs = Math.max(1_000, opts.heartbeatIntervalMs ?? 25_000);
    this.heartbeatTimeoutMs = Math.max(500, opts.heartbeatTimeoutMs ?? 15_000);
    this.baseBackoffMs = Math.max(50, opts.baseBackoffMs ?? 1_000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? 30_000);
    this.randomFn = opts.randomFn ?? Math.random;
  }

  isConnected(): boolean { return this.connected; }
  isPaused(): boolean { return this.paused; }

  start(): void {
    if (this.started && !this.paused && this.ws) return;
    this.started = true; this.paused = false; this.attempt = 0; this.consecutiveAuthFailures = 0;
    this.openSocket();
  }

  stop(): void {
    this.started = false; this.paused = false; this.generation += 1;
    this.clearTimers(); this.closeCurrentSocket(); this.setConnected(false);
  }

  pause(): void {
    if (!this.started || this.paused) return;
    this.paused = true; this.generation += 1;
    this.clearTimers(); this.closeCurrentSocket(); this.setConnected(false);
  }

  resume(): void {
    if (!this.started) { this.start(); return; }
    if (!this.paused && this.ws) return;
    this.paused = false; this.attempt = 0; this.consecutiveAuthFailures = 0;
    this.clearReconnectTimer();
    this.openSocket();
  }

  onOnline(): void {
    if (!this.started || this.paused) return;
    if (this.ws && this.ws.readyState === WS_READY_OPEN) { this.sendPingFrame(); return; }
    this.attempt = 0; this.clearReconnectTimer(); this.openSocket();
  }

  notifyOnline(): void { this.onOnline(); }

  computeBackoffDelayMs(attempt = this.attempt): number {
    const capped = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.max(0, attempt)));
    const jitter = 0.8 + this.randomFn() * 0.4;
    return Math.min(this.maxBackoffMs, Math.max(this.baseBackoffMs, Math.round(capped * jitter)));
  }

  private setConnected(next: boolean): void {
    if (this.connected !== next) { this.connected = next; this.opts.onStateChange?.(next); }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    this.awaitingPongSince = null;
  }

  private clearTimers(): void { this.clearReconnectTimer(); this.clearHeartbeatTimer(); }

  private closeCurrentSocket(): void {
    const prev = this.ws;
    this.ws = null;
    if (!prev) return;
    prev.onopen = null; prev.onmessage = null; prev.onclose = null; prev.onerror = null;
    try { prev.close(); } catch {}
  }

  private sendPingFrame(): void {
    if (!this.ws || this.ws.readyState !== WS_READY_OPEN) return;
    try {
      if (this.awaitingPongSince === null) this.awaitingPongSince = Date.now();
      this.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
    } catch { this.forceCycleDeadSocket(); }
  }

  private forceCycleDeadSocket(): void {
    const gen = this.generation;
    this.clearHeartbeatTimer(); this.closeCurrentSocket(); this.setConnected(false);
    this.scheduleReconnect(gen);
  }

  private scheduleReconnect(expectedGen: number): void {
    if (!this.started || this.paused || expectedGen !== this.generation) return;
    this.clearReconnectTimer();
    const delayMs = this.computeBackoffDelayMs(this.attempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.started && !this.paused && expectedGen === this.generation) this.openSocket();
    }, delayMs);
  }

  private createSocket(url: string): VaultWebSocketLike | null {
    if (this.opts.webSocketFactory) return this.opts.webSocketFactory(url);
    return typeof globalThis.WebSocket === 'function' ? (new globalThis.WebSocket(url) as unknown as VaultWebSocketLike) : null;
  }

  private openSocket(): void {
    if (!this.started || this.paused) return;
    const gen = ++this.generation;
    this.clearTimers(); this.closeCurrentSocket();

    const token = (this.refreshedOverrideToken ?? this.opts.getAccessToken())?.trim() ?? '';
    this.refreshedOverrideToken = null;
    if (!token || !this.opts.vaultId.trim()) { this.scheduleReconnect(gen); return; }

    let socket: VaultWebSocketLike | null = null;
    try {
      socket = this.createSocket(
        buildVaultStreamWsUrl({ serverUrl: this.opts.serverUrl, vaultId: this.opts.vaultId, accessToken: token, pathStyle: this.opts.pathStyle })
      );
    } catch { this.scheduleReconnect(gen); return; }
    if (!socket) return;
    this.ws = socket;

    socket.onopen = () => {
      if (gen !== this.generation || !this.started || this.paused) return;
      this.attempt = 0; this.consecutiveAuthFailures = 0; this.awaitingPongSince = null;
      this.setConnected(true);
      this.clearHeartbeatTimer();
      this.heartbeatTimer = setInterval(() => {
        if (gen !== this.generation || !this.ws || this.ws.readyState !== WS_READY_OPEN) return;
        if (this.awaitingPongSince !== null && Date.now() - this.awaitingPongSince >= this.heartbeatTimeoutMs) {
          this.forceCycleDeadSocket(); return;
        }
        this.sendPingFrame();
      }, this.heartbeatIntervalMs);
    };

    socket.onmessage = (ev) => {
      if (gen !== this.generation || !this.started || this.paused) return;
      this.awaitingPongSince = null;
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; vaultId?: string; latestSeq?: number };
        if (msg.type === 'seq' && typeof msg.latestSeq === 'number') {
          this.opts.onSeqWakeup({
            vaultId: typeof msg.vaultId === 'string' && msg.vaultId ? msg.vaultId : this.opts.vaultId,
            latestSeq: msg.latestSeq
          });
        }
      } catch {}
    };

    socket.onerror = () => { if (gen === this.generation) { try { socket?.close(); } catch {} } };

    socket.onclose = (ev) => {
      if (gen !== this.generation || !this.started || this.paused) return;
      this.clearHeartbeatTimer(); this.ws = null; this.setConnected(false);

      if (ev.code === 4001 && this.opts.onAuthRefresh && this.consecutiveAuthFailures === 0) {
        this.consecutiveAuthFailures += 1;
        void this.opts.onAuthRefresh().then((refreshed) => {
          if (gen !== this.generation || !this.started || this.paused) return;
          if (typeof refreshed === 'string' && refreshed.trim()) {
            this.refreshedOverrideToken = refreshed.trim();
            this.attempt = 0; this.openSocket();
          } else if (refreshed === true) {
            this.attempt = 0; this.openSocket();
          } else {
            this.scheduleReconnect(gen);
          }
        }).catch(() => { if (gen === this.generation) this.scheduleReconnect(gen); });
        return;
      }
      this.scheduleReconnect(gen);
    };
  }
}
