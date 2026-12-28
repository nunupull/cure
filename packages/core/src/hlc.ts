/**
 * Hybrid Logical Clock (HLC) for deterministic, strictly monotonic field-level LWW ordering
 * across offline devices without relying on synchronized system clocks.
 *
 * Wire format: `<13-digit-zero-padded-ms>:<4-hex-uppercase-counter>:<nodeId>`
 * Lexicographic UTF-16 order matches causal/HLC order.
 */

export interface HlcTimestamp {
  wallMs: number;
  counter: number;
  nodeId: string;
}

const MAX_COUNTER = 0xffff;
export const HLC_MAX_DRIFT_MS = 120_000; // 2 minutes sanity guard against skewed peer clocks
const MAX_DRIFT_MS = HLC_MAX_DRIFT_MS;

export function packHlc(ts: HlcTimestamp): string {
  const wall = Math.max(0, Math.floor(ts.wallMs)).toString(10).padStart(13, '0');
  const cnt = (ts.counter & MAX_COUNTER).toString(16).toUpperCase().padStart(4, '0');
  return `${wall}:${cnt}:${ts.nodeId}`;
}

export function unpackHlc(raw: string): HlcTimestamp {
  const first = raw.indexOf(':');
  const second = raw.indexOf(':', first + 1);
  if (first === -1 || second === -1) {
    throw new Error(`Invalid HLC string: ${raw}`);
  }
  const wallMs = Number.parseInt(raw.slice(0, first), 10);
  const counter = Number.parseInt(raw.slice(first + 1, second), 16);
  const nodeId = raw.slice(second + 1);
  if (!Number.isFinite(wallMs) || !Number.isFinite(counter) || !nodeId) {
    throw new Error(`Malformed HLC string: ${raw}`);
  }
  return { wallMs, counter, nodeId };
}

export function clampRemoteHlc(
  remoteRaw: string,
  nowMs: number = Date.now(),
  maxDriftMs: number = HLC_MAX_DRIFT_MS
): { hlc: string; clamped: boolean; driftMs: number } {
  let parsed: HlcTimestamp;
  try {
    parsed = unpackHlc(remoteRaw);
  } catch {
    return { hlc: remoteRaw, clamped: false, driftMs: 0 };
  }
  const limitMs = Math.max(0, Math.floor(nowMs + Math.max(0, maxDriftMs)));
  const driftMs = parsed.wallMs - nowMs;
  if (parsed.wallMs <= limitMs) {
    return { hlc: remoteRaw, clamped: false, driftMs };
  }
  return {
    hlc: packHlc({
      wallMs: limitMs,
      counter: Math.min(MAX_COUNTER, Math.max(0, parsed.counter)),
      nodeId: parsed.nodeId
    }),
    clamped: true,
    driftMs
  };
}

export function compareHlc(a: string, b: string): -1 | 0 | 1 {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export class HlcClock {
  private lastWallMs = 0;
  private lastCounter = 0;
  private readonly nodeId: string;
  private readonly nowFn: () => number;

  constructor(nodeId: string, initialHlc?: string | null, nowFn: () => number = Date.now) {
    this.nodeId = nodeId;
    this.nowFn = nowFn;
    if (initialHlc) {
      const parsed = unpackHlc(initialHlc);
      this.lastWallMs = parsed.wallMs;
      this.lastCounter = parsed.counter;
    }
  }

  tick(): string {
    const physical = this.nowFn();
    if (physical > this.lastWallMs) {
      this.lastWallMs = physical;
      this.lastCounter = 0;
    } else {
      if (this.lastCounter >= MAX_COUNTER) {
        this.lastWallMs += 1;
        this.lastCounter = 0;
      } else {
        this.lastCounter += 1;
      }
    }
    return packHlc({
      wallMs: this.lastWallMs,
      counter: this.lastCounter,
      nodeId: this.nodeId
    });
  }

  receive(remoteRaw: string): string {
    const remote = unpackHlc(remoteRaw);
    const physical = this.nowFn();
    const clampedRemoteWall =
      remote.wallMs > physical + MAX_DRIFT_MS ? physical + MAX_DRIFT_MS : remote.wallMs;

    if (physical > this.lastWallMs && physical > clampedRemoteWall) {
      this.lastWallMs = physical;
      this.lastCounter = 0;
    } else if (this.lastWallMs === clampedRemoteWall) {
      this.lastCounter = Math.max(this.lastCounter, remote.counter) + 1;
    } else if (this.lastWallMs > clampedRemoteWall) {
      this.lastCounter += 1;
    } else {
      this.lastWallMs = clampedRemoteWall;
      this.lastCounter = remote.counter + 1;
    }

    if (this.lastCounter > MAX_COUNTER) {
      this.lastWallMs += 1;
      this.lastCounter = 0;
    }

    return packHlc({
      wallMs: this.lastWallMs,
      counter: this.lastCounter,
      nodeId: this.nodeId
    });
  }

  peek(): string {
    return packHlc({
      wallMs: this.lastWallMs,
      counter: this.lastCounter,
      nodeId: this.nodeId
    });
  }
}
