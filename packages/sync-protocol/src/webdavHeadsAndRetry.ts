/**
 * Nutstore (坚果云) / Nextcloud WebDAV rate-limit backoff (`HTTP 429` & `503 BlockedTemporarily`)
 * and lightweight per-device `cure-vault-v1/heads/<deviceId>.json` index helpers to avoid `O(1 + D)`
 * idle `PROPFIND` storms while remaining 100% backward-compatible with `v0.3.0` vaults.
 */

import { z } from 'zod';
import type { WebDavHttpResponse, WebDavMethod } from './webdavTypes';
import {
  WEBDAV_PROPFIND_XML_BODY,
  compareWebDavBatchKeys,
  parseWebDavMultistatusXml,
  type WebDavDeviceCursorMap,
  type WebDavPropfindEntry
} from './webdavXml';

export interface WebDavRetryPolicy {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export const WebDavDeviceHeadSchema = z.object({
  format: z.literal('cure-webdav-head-v1'),
  deviceId: z.string().min(1).max(128),
  latestBatchKey: z.string().min(1).max(256),
  updatedAt: z.number().int().nonnegative(),
  noncePad: z.string().max(128).optional()
});
export type WebDavDeviceHead = z.infer<typeof WebDavDeviceHeadSchema>;

export interface WebDavHeadCacheEntry {
  signature: string | null;
  latestBatchKey: string;
}

export interface WebDavHeadProbeResult {
  supported: boolean;
  candidateDevices: Set<string>;
  probedHeadSigs: Map<string, string | null>;
}

const headTextDecoder = new TextDecoder();
const headTextEncoder = new TextEncoder();

export function isNutstoreWebDavUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'jianguoyun.com' || host.endsWith('.jianguoyun.com');
  } catch {
    return false;
  }
}

export function parseRetryAfterMs(
  retryAfterHeader: string | undefined,
  nowMs = Date.now()
): number | null {
  if (!retryAfterHeader) return null;
  const trimmed = retryAfterHeader.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    return Math.max(0, Number.parseInt(trimmed, 10) * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

export function computeWebDavBackoffMs(
  attempt: number,
  headers: Record<string, string>,
  policy?: WebDavRetryPolicy,
  nowMs = Date.now()
): number {
  const base = Math.max(5, policy?.baseDelayMs ?? 350);
  const cap = Math.max(base, policy?.maxDelayMs ?? 12_000);
  const headerMs = parseRetryAfterMs(headers['retry-after'], nowMs);
  if (headerMs !== null) {
    return Math.min(cap, Math.max(base, headerMs));
  }
  const exp = base * Math.pow(2, Math.max(0, attempt));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.min(cap, Math.round(exp * jitter));
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildWebDavHeadSignature(ent: WebDavPropfindEntry): string | null {
  if (ent.etag === null && ent.lastModified === null && ent.contentLength === null) {
    return null;
  }
  return `${ent.etag ?? ''}|${ent.lastModified ?? ''}|${ent.contentLength ?? ''}`;
}

/**
 * Serializes `WebDavDeviceHead` while stepping `noncePad` length so even stripped WebDAV servers
 * that omit `<getetag>` and `<getlastmodified>` (exposing only `<getcontentlength>`) reflect
 * a changed signature on every push.
 */
export function serializeWebDavDeviceHead(
  params: { sanitizedDeviceId: string; latestBatchKey: string; updatedAt: number },
  prevByteLength?: number
): { json: string; byteLength: number } {
  let padLen = (params.updatedAt % 89) + 1;
  for (let step = 0; step < 3; step++) {
    const doc: WebDavDeviceHead = {
      format: 'cure-webdav-head-v1',
      deviceId: params.sanitizedDeviceId,
      latestBatchKey: params.latestBatchKey,
      updatedAt: params.updatedAt,
      noncePad: 'x'.repeat(padLen)
    };
    const json = JSON.stringify(doc);
    const byteLength = headTextEncoder.encode(json).byteLength;
    if (prevByteLength === undefined || byteLength !== prevByteLength) {
      return { json, byteLength };
    }
    padLen = (padLen % 89) + 1;
  }
  const fallback = JSON.stringify({
    format: 'cure-webdav-head-v1',
    deviceId: params.sanitizedDeviceId,
    latestBatchKey: params.latestBatchKey,
    updatedAt: params.updatedAt
  } satisfies WebDavDeviceHead);
  return { json: fallback, byteLength: headTextEncoder.encode(fallback).byteLength };
}

export async function probeWebDavHeadChanges(params: {
  vaultRootUrl: string;
  prevCursor: WebDavDeviceCursorMap;
  cachedHeadByDevice: Map<string, WebDavHeadCacheEntry>;
  send: (
    method: WebDavMethod,
    url: string,
    headers?: Record<string, string>,
    body?: string | Uint8Array | null
  ) => Promise<WebDavHttpResponse>;
}): Promise<WebDavHeadProbeResult> {
  const headsUrl = `${params.vaultRootUrl}/heads/`;
  const res = await params.send(
    'PROPFIND',
    headsUrl,
    { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
    WEBDAV_PROPFIND_XML_BODY
  );
  if (res.status !== 207 && res.status !== 200) {
    return { supported: false, candidateDevices: new Set(), probedHeadSigs: new Map() };
  }
  const entries = parseWebDavMultistatusXml(headTextDecoder.decode(res.body), headsUrl).filter(
    (e) => !e.isCollection && e.name.endsWith('.json')
  );
  if (entries.length === 0) {
    return { supported: false, candidateDevices: new Set(), probedHeadSigs: new Map() };
  }

  const changed = new Set<string>();
  const probedHeadSigs = new Map<string, string | null>();

  for (const ent of entries) {
    const devId = ent.name.slice(0, -5);
    const sig = buildWebDavHeadSignature(ent);
    probedHeadSigs.set(devId, sig);

    const cursorKey = params.prevCursor[devId];
    // Brand-new remote device not in local cursor yet: must scan `ops/<devId>/` directly (0 extra head GET!)
    if (!cursorKey) {
      changed.add(devId);
      continue;
    }

    const cached = params.cachedHeadByDevice.get(devId);
    if (cached && compareWebDavBatchKeys(cached.latestBatchKey, cursorKey) > 0) {
      changed.add(devId);
      continue;
    }
    if (
      sig &&
      cached &&
      cached.signature === sig &&
      compareWebDavBatchKeys(cached.latestBatchKey, cursorKey) <= 0
    ) {
      continue;
    }

    const getHead = await params.send('GET', `${headsUrl}${encodeURIComponent(ent.name)}`, {
      Accept: 'application/json'
    });
    if (getHead.status >= 200 && getHead.status < 300) {
      try {
        const parsed = WebDavDeviceHeadSchema.safeParse(
          JSON.parse(headTextDecoder.decode(getHead.body))
        );
        if (parsed.success) {
          params.cachedHeadByDevice.set(devId, {
            signature: sig,
            latestBatchKey: parsed.data.latestBatchKey
          });
          if (compareWebDavBatchKeys(parsed.data.latestBatchKey, cursorKey) > 0) {
            changed.add(devId);
          }
          continue;
        }
      } catch {
        // fall through to full device dir scan
      }
    }
    changed.add(devId);
  }

  return { supported: true, candidateDevices: changed, probedHeadSigs };
}
