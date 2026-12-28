import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VaultStreamClient,
  buildVaultStreamWsUrl,
  type VaultStreamSeqEvent,
  type VaultWebSocketLike
} from '../streamClient';

class MockWebSocket implements VaultWebSocketLike {
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  readonly sentFrames: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  constructor(public readonly url: string) {}

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('Socket not open');
    this.sentFrames.push(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = { code, reason };
    const handler = this.onclose;
    if (handler) handler({ code, reason });
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  simulateMessage(payload: unknown): void {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.onmessage?.({ data: raw });
  }

  simulateServerClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('VaultStreamClient resilient WebSocket wakeup engine (v0.5.0)', () => {
  it('builds normalized ws:// and wss:// URLs for both /v1/ws and /v1/vaults/:id/stream', () => {
    expect(
      buildVaultStreamWsUrl({
        serverUrl: 'https://sync.example.org///',
        vaultId: 'vault/main 1',
        accessToken: 'jwt+token=1'
      })
    ).toBe('wss://sync.example.org/v1/ws?vaultId=vault%2Fmain%201&token=jwt%2Btoken%3D1');

    expect(
      buildVaultStreamWsUrl({
        serverUrl: 'http://127.0.0.1:8787',
        vaultId: 'v-01',
        accessToken: 'tok-abc',
        pathStyle: 'vault-stream'
      })
    ).toBe('ws://127.0.0.1:8787/v1/vaults/v-01/stream?token=tok-abc');
  });

  it('dispatches seq wakeups, tolerates malformed frames, and cycles silent dead-proxy sockets via 25s ping heartbeat', () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    const seqEvents: VaultStreamSeqEvent[] = [];
    const states: boolean[] = [];

    const client = new VaultStreamClient({
      serverUrl: 'https://sync.example.org',
      vaultId: 'vault-alpha',
      getAccessToken: () => 'token-initial',
      onSeqWakeup: (ev) => seqEvents.push(ev),
      onStateChange: (connected) => states.push(connected),
      heartbeatIntervalMs: 25_000,
      heartbeatTimeoutMs: 15_000,
      baseBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      randomFn: () => 0.5, // jitter = 1.0
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    client.start();
    expect(sockets).toHaveLength(1);
    sockets[0]!.simulateOpen();
    expect(client.isConnected()).toBe(true);
    expect(states).toEqual([true]);

    // Malformed non-JSON frame is safely ignored; valid seq frame wakes sync engine
    sockets[0]!.simulateMessage('not-json-{{{');
    sockets[0]!.simulateMessage({ type: 'seq', vaultId: 'vault-alpha', latestSeq: 19 });
    expect(seqEvents).toEqual([{ vaultId: 'vault-alpha', latestSeq: 19 }]);

    // First 25s heartbeat sends { type: 'ping' }; server replies { type: 'pong' } -> socket stays healthy
    vi.advanceTimersByTime(25_000);
    expect(sockets[0]!.sentFrames).toHaveLength(1);
    expect(JSON.parse(sockets[0]!.sentFrames[0]!)).toMatchObject({ type: 'ping' });
    sockets[0]!.simulateMessage({ type: 'pong', ts: Date.now() });

    // Second 25s heartbeat sends ping, but intermediate NAT/proxy silently drops all traffic (no pong)
    vi.advanceTimersByTime(25_000);
    expect(sockets[0]!.sentFrames).toHaveLength(2);

    // Next 25s tick (>= 15s heartbeatTimeoutMs without pong) detects dead socket, closes it, and schedules 1s reconnect
    vi.advanceTimersByTime(25_000);
    expect(client.isConnected()).toBe(false);
    expect(states).toEqual([true, false]);
    expect(sockets).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.simulateOpen();
    expect(client.isConnected()).toBe(true);

    client.stop();
    expect(client.isConnected()).toBe(false);
  });

  it('refreshes expired JWT on 4001 immediately, and guards against infinite 0ms reconnect storms when device is revoked', async () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    let currentToken = 'expired-jwt-1';
    let refreshCalls = 0;

    const client = new VaultStreamClient({
      serverUrl: 'http://127.0.0.1:8787',
      vaultId: 'vault-auth',
      getAccessToken: () => currentToken,
      onSeqWakeup: () => {},
      onAuthRefresh: async () => {
        refreshCalls += 1;
        currentToken = `refreshed-jwt-${refreshCalls}`;
        return currentToken;
      },
      baseBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      randomFn: () => 0.5,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    client.start();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain('token=expired-jwt-1');

    // Case A: Server closes with 4001 (expired JWT) -> onAuthRefresh runs once and reconnects immediately
    sockets[0]!.simulateServerClose(4001, 'unauthorized');
    await Promise.resolve();
    await Promise.resolve();

    expect(refreshCalls).toBe(1);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toContain('token=refreshed-jwt-1');

    // Fresh token succeeds (`onopen` resets consecutiveAuthFailures to 0)
    sockets[1]!.simulateOpen();
    expect(client.isConnected()).toBe(true);

    // Case B: Device is later revoked! Server closes active socket with 4001 -> client tries refresh once,
    // AND the new socket ALSO closes with 4001 before `onopen`. Anti-loop guard must NOT call onAuthRefresh
    // a second time in a 0ms loop — it must back off!
    sockets[1]!.simulateServerClose(4001, 'device_revoked');
    await Promise.resolve();
    await Promise.resolve();

    expect(refreshCalls).toBe(2);
    expect(sockets).toHaveLength(3);
    expect(sockets[2]!.url).toContain('token=refreshed-jwt-2');

    // Immediate 4001 rejection before onopen -> MUST fall back to 1000ms timer, NOT immediate socket #4!
    sockets[2]!.simulateServerClose(4001, 'device_revoked');
    await Promise.resolve();
    await Promise.resolve();

    expect(refreshCalls).toBe(2);
    expect(sockets).toHaveLength(3);

    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(4);

    client.stop();
  });

  it('supports jittered 1s->30s exponential backoff, pause()/resume() for mobile backgrounding, and instant onOnline() recovery', () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];

    const client = new VaultStreamClient({
      serverUrl: 'https://sync.example.org',
      vaultId: 'vault-lifecycle',
      getAccessToken: () => 'tok-1',
      onSeqWakeup: () => {},
      baseBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      randomFn: () => 0.5, // deterministic 1.0x multiplier
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    expect(client.computeBackoffDelayMs(0)).toBe(1_000);
    expect(client.computeBackoffDelayMs(1)).toBe(2_000);
    expect(client.computeBackoffDelayMs(3)).toBe(8_000);
    expect(client.computeBackoffDelayMs(8)).toBe(30_000);

    client.start();
    expect(sockets).toHaveLength(1);

    // Repeated network drops escalate backoff: 1s -> 2s -> 4s
    sockets[0]!.simulateServerClose(1006);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);

    sockets[1]!.simulateServerClose(1006);
    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(3);

    // socket[2] fails -> 4s timer scheduled; OS reports `online` after 200ms -> cuts backoff short immediately!
    sockets[2]!.simulateServerClose(1006);
    vi.advanceTimersByTime(200);
    expect(sockets).toHaveLength(3);
    client.onOnline();
    expect(sockets).toHaveLength(4);
    sockets[3]!.simulateOpen();

    // `onOnline()` while already open probes liveness immediately with a ping frame
    client.onOnline();
    expect(sockets[3]!.sentFrames).toHaveLength(1);

    // `pause()` closes socket and halts all background reconnects while Android app is backgrounded
    client.pause();
    expect(client.isPaused()).toBe(true);
    expect(client.isConnected()).toBe(false);
    vi.advanceTimersByTime(300_000);
    expect(sockets).toHaveLength(4);

    // `resume()` wakes immediately on foreground return
    client.resume();
    expect(client.isPaused()).toBe(false);
    expect(sockets).toHaveLength(5);

    client.stop();
  });
});
