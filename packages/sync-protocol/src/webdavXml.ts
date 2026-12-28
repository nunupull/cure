/**
 * WebDAV path normalization, target isolation key builder, per-device incremental cursor codec,
 * monotonic batch key comparator, and namespace-agnostic RFC 4918 `PROPFIND` XML parser
 * (compatible with Nextcloud/SabreDAV `d:`, Nutstore/Synology `D:`/`lp1:`, and Alist unprefixed XML).
 */

export const WEBDAV_VAULT_DIR_NAME = 'cure-vault-v1';

export interface NormalizedWebDavEndpoint {
  origin: string;
  normalizedRemotePath: string; // canonical decoded path starting with '/', no trailing '/' (except '/')
  baseUrl: string; // encoded origin + path without trailing '/'
  vaultRootUrl: string; // `${baseUrl}/cure-vault-v1`
}

export interface WebDavTargetInput {
  url: string;
  remotePath?: string | null;
  username: string;
  vaultId?: string | null;
}

export type WebDavDeviceCursorMap = Record<string, string>;

export interface WebDavPropfindEntry {
  href: string;
  decodedPath: string;
  name: string;
  isCollection: boolean;
  contentLength: number | null;
  etag: string | null;
  lastModified: string | null;
}

function decodePathSegmentSafe(seg: string): string {
  try {
    return decodeURIComponent(seg).normalize('NFC');
  } catch {
    return seg.normalize('NFC');
  }
}

function splitAndValidateSegments(rawPath: string): string[] {
  const out: string[] = [];
  for (const rawSeg of rawPath.replace(/\\/g, '/').split('/')) {
    if (!rawSeg || rawSeg === '.') continue;
    const decoded = decodePathSegmentSafe(rawSeg).trim();
    if (!decoded || decoded === '.') continue;
    if (decoded === '..') {
      throw new Error('WebDAV 远端路径不能包含上级目录跳转 ".."');
    }
    if (/[\0\r\n]/.test(decoded)) {
      throw new Error('WebDAV 远端路径包含非法控制字符');
    }
    out.push(decoded);
  }
  return out;
}

export function normalizeWebDavEndpoint(
  rawUrl: string,
  remotePath?: string | null
): NormalizedWebDavEndpoint {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('WebDAV 服务器地址不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('WebDAV 服务器地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WebDAV 服务器地址必须以 http:// 或 https:// 开头');
  }
  if (parsed.username || parsed.password) {
    throw new Error('请不要将账号密码拼入 WebDAV 地址中，请在账号与密码栏分别填写');
  }

  const baseSegments = splitAndValidateSegments(parsed.pathname);
  const extraSegments = remotePath ? splitAndValidateSegments(remotePath) : [];
  const allSegments = [...baseSegments, ...extraSegments];

  // Avoid double-nesting if user already included `/cure-vault-v1` at the tail
  if (
    allSegments.length > 0 &&
    allSegments[allSegments.length - 1]!.toLowerCase() === WEBDAV_VAULT_DIR_NAME
  ) {
    allSegments.pop();
  }

  const normalizedRemotePath = allSegments.length === 0 ? '/' : `/${allSegments.join('/')}`;
  const encodedPath =
    allSegments.length === 0 ? '' : `/${allSegments.map((s) => encodeURIComponent(s)).join('/')}`;
  const baseUrl = `${parsed.origin}${encodedPath}`;
  const vaultRootUrl = `${baseUrl}/${WEBDAV_VAULT_DIR_NAME}`;

  return {
    origin: parsed.origin,
    normalizedRemotePath,
    baseUrl,
    vaultRootUrl
  };
}

export function buildWebDavSyncTargetKey(input: WebDavTargetInput): string;
export function buildWebDavSyncTargetKey(
  url: string,
  remotePath: string | null | undefined,
  username: string,
  vaultId?: string | null
): string;
export function buildWebDavSyncTargetKey(
  urlOrInput: string | WebDavTargetInput,
  remotePath?: string | null,
  username?: string,
  vaultId?: string | null
): string {
  const cfg: WebDavTargetInput =
    typeof urlOrInput === 'string'
      ? { url: urlOrInput, remotePath, username: username ?? '', vaultId }
      : urlOrInput;
  const cleanUser = cfg.username.trim();
  if (!cleanUser) {
    throw new Error('WebDAV 用户名不能为空');
  }
  const norm = normalizeWebDavEndpoint(cfg.url, cfg.remotePath);
  const cleanVault = cfg.vaultId?.trim();
  return cleanVault
    ? `webdav|${norm.origin}|${norm.normalizedRemotePath}|${cleanUser}|${cleanVault}`
    : `webdav|${norm.origin}|${norm.normalizedRemotePath}|${cleanUser}`;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Produce a URL/filesystem-safe device folder name under `ops/<sanitizedDeviceId>/`.
 * Clean alphanumeric/UUID device IDs remain verbatim; unsafe IDs receive a deterministic
 * 8-char hash suffix to prevent collisions.
 */
export function sanitizeWebDavDeviceId(deviceId: string): string {
  const trimmed = deviceId.trim();
  if (!trimmed) return 'device-unknown';
  if (/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) {
    return trimmed;
  }
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const prefix = cleaned || 'device';
  return `${prefix}-${fnv1aHex(trimmed)}`;
}

export function parseBatchKeyParts(batchKey: string): { timestampMs: number; batchId: string } | null {
  const clean = batchKey.endsWith('.json') ? batchKey.slice(0, -5) : batchKey;
  const m = /^(\d{1,20})-(.+)$/.exec(clean);
  if (!m) return null;
  const ts = Number(m[1]);
  if (!Number.isFinite(ts) || ts < 0) return null;
  return { timestampMs: ts, batchId: m[2]! };
}

export function formatWebDavBatchFilename(timestampMs: number, clientBatchId: string): string {
  const safeTs = Math.max(0, Math.floor(timestampMs));
  const paddedTs = String(safeTs).padStart(13, '0');
  const safeId = clientBatchId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'batch';
  return `${paddedTs}-${safeId}.json`;
}

/**
 * Deterministic ordering for `<timestampMs>-<clientBatchId>.json` batch filenames.
 * Compares numeric timestamp first, then ties lexicographically on `clientBatchId`.
 */
export function compareWebDavBatchKeys(a: string, b: string): number {
  if (a === b) return 0;
  const pa = parseBatchKeyParts(a);
  const pb = parseBatchKeyParts(b);
  if (pa && pb) {
    if (pa.timestampMs !== pb.timestampMs) {
      return pa.timestampMs < pb.timestampMs ? -1 : 1;
    }
    return pa.batchId < pb.batchId ? -1 : pa.batchId > pb.batchId ? 1 : 0;
  }
  return a < b ? -1 : 1;
}

export function serializeWebDavCursor(cursor: WebDavDeviceCursorMap): string {
  const devices: WebDavDeviceCursorMap = {};
  for (const key of Object.keys(cursor).sort()) {
    const val = cursor[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      devices[key] = val.trim();
    }
  }
  return JSON.stringify({ v: 1, devices });
}

export function parseWebDavCursor(raw: string | null | undefined): WebDavDeviceCursorMap {
  if (!raw) return {};
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0' || trimmed === '{}') return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const source =
      rec.v === 1 && rec.devices && typeof rec.devices === 'object' && !Array.isArray(rec.devices)
        ? (rec.devices as Record<string, unknown>)
        : rec;
    const out: WebDavDeviceCursorMap = {};
    for (const [k, v] of Object.entries(source)) {
      if (k === 'v' && typeof v === 'number') continue;
      if (typeof v === 'string' && v.trim().length > 0) {
        out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractFirstTagText(xml: string, localName: string): string | null {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_.-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${localName}\\s*>`,
    'i'
  );
  const m = re.exec(xml);
  return m ? decodeXmlEntities(m[1]!).trim() : null;
}

function extractAllTagBlocks(xml: string, localName: string): string[] {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_.-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${localName}\\s*>`,
    'gi'
  );
  const blocks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    blocks.push(m[1]!);
  }
  return blocks;
}

function normalizeHrefToDecodedPath(href: string): string {
  let pathname = href.trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      // keep raw
    }
  } else {
    const qIdx = pathname.indexOf('?');
    if (qIdx !== -1) pathname = pathname.slice(0, qIdx);
  }
  const segs = pathname
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => decodePathSegmentSafe(s));
  return `/${segs.join('/')}`;
}

export const WEBDAV_PROPFIND_XML_BODY = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<d:propfind xmlns:d="DAV:">',
  '  <d:prop>',
  '    <d:resourcetype/>',
  '    <d:getcontentlength/>',
  '    <d:getetag/>',
  '    <d:getlastmodified/>',
  '  </d:prop>',
  '</d:propfind>'
].join('\n');

export function isValidMultistatusXml(xml: string): boolean {
  const cleaned = xml.replace(/<!--[\s\S]*?-->/g, '');
  return /<(?:[A-Za-z0-9_.-]+:)?multistatus(?:\s|>)/i.test(cleaned);
}

/**
 * Parse WebDAV `207 Multi-Status` XML into direct children of `requestedUrlOrPath`
 * (filtering out the self-entry of the queried collection itself).
 */
export function parseWebDavMultistatusXml(
  xml: string,
  requestedUrlOrPath?: string
): WebDavPropfindEntry[] {
  const cleaned = xml.replace(/<!--[\s\S]*?-->/g, '');
  if (!isValidMultistatusXml(cleaned)) {
    return [];
  }

  const selfPath = requestedUrlOrPath ? normalizeHrefToDecodedPath(requestedUrlOrPath) : null;
  const vaultMarkerIdx = selfPath ? selfPath.indexOf(`/${WEBDAV_VAULT_DIR_NAME}`) : -1;
  const selfVaultSuffix = vaultMarkerIdx !== -1 && selfPath ? selfPath.slice(vaultMarkerIdx) : null;

  const responses = extractAllTagBlocks(cleaned, 'response');
  const entries: WebDavPropfindEntry[] = [];
  const seenNames = new Set<string>();

  for (const resp of responses) {
    const href = extractFirstTagText(resp, 'href');
    if (!href) continue;

    const decodedPath = normalizeHrefToDecodedPath(href);
    if (selfPath) {
      if (decodedPath === selfPath) continue;
      if (selfVaultSuffix && decodedPath.endsWith(selfVaultSuffix)) {
        const prefixLen = decodedPath.length - selfVaultSuffix.length;
        if (prefixLen === 0 || decodedPath[prefixLen] === '/') continue;
      }
      // If selfPath is an ancestor, only keep immediate direct children (depth 1)
      const prefix = selfPath === '/' ? '/' : `${selfPath}/`;
      if (decodedPath.startsWith(prefix)) {
        const rel = decodedPath.slice(prefix.length);
        if (!rel || rel.includes('/')) continue;
      } else if (selfVaultSuffix) {
        const suffixIdx = decodedPath.indexOf(`${selfVaultSuffix}/`);
        if (suffixIdx !== -1) {
          const rel = decodedPath.slice(suffixIdx + selfVaultSuffix.length + 1);
          if (!rel || rel.includes('/')) continue;
        }
      }
    }

    const propstats = extractAllTagBlocks(resp, 'propstat');
    let activePropXml = resp;
    if (propstats.length > 0) {
      const okBlocks = propstats.filter((ps) => {
        const st = extractFirstTagText(ps, 'status');
        return !st || /\b200\b/.test(st);
      });
      activePropXml = okBlocks.length > 0 ? okBlocks.join('\n') : propstats[0]!;
    }

    const resourceTypeBlocks = extractAllTagBlocks(activePropXml, 'resourcetype');
    const hasSelfClosingResourceType = /<(?:[A-Za-z0-9_.-]+:)?resourcetype(?:\s[^>]*)?\/>/i.test(
      activePropXml
    );
    let isCollection = false;
    if (resourceTypeBlocks.length > 0) {
      isCollection = resourceTypeBlocks.some((rt) =>
        /<(?:[A-Za-z0-9_.-]+:)?collection(?:\s[^>]*)?\/?>/i.test(rt)
      );
    } else if (!hasSelfClosingResourceType && href.trim().endsWith('/')) {
      isCollection = true;
    }

    const rawLen = extractFirstTagText(activePropXml, 'getcontentlength');
    const parsedLen = rawLen !== null && /^\d+$/.test(rawLen) ? Number.parseInt(rawLen, 10) : null;
    const etag = extractFirstTagText(activePropXml, 'getetag');
    const lastModified = extractFirstTagText(activePropXml, 'getlastmodified');

    const segments = decodedPath.split('/').filter((s) => s.length > 0);
    const name = segments[segments.length - 1] ?? '';
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);

    entries.push({
      href,
      decodedPath,
      name,
      isCollection,
      contentLength: parsedLen,
      etag,
      lastModified
    });
  }

  return entries;
}
