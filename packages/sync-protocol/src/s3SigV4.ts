/**
 * Zero-dependency WebCrypto AWS Signature Version 4 (SigV4) request signer,
 * S3 endpoint/prefix normalizer, `buildS3SyncTargetKey`, and `ListObjectsV2` XML parser
 * (compatible with Cloudflare R2, MinIO, Aliyun OSS, Backblaze B2, and AWS S3).
 */

import { z } from 'zod';
import { computeSha256Hex } from './webdavTypes';
import { WEBDAV_VAULT_DIR_NAME } from './webdavXml';

export const S3VaultManifestSchema = z.object({
  format: z.enum(['cure-s3-v1', 'cure-webdav-v1']),
  vaultId: z.string().min(1).max(128),
  createdAt: z.number().int().nonnegative()
});
export type S3VaultManifest = z.infer<typeof S3VaultManifestSchema>;

export type S3HttpMethod = 'GET' | 'PUT' | 'HEAD';

export interface S3HttpRequest {
  method: S3HttpMethod;
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  timeoutMs?: number;
}

export interface S3HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface S3HttpTransport {
  request(req: S3HttpRequest): Promise<S3HttpResponse>;
}

export interface S3ConnectionConfig {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  keyPrefix?: string | null;
  forcePathStyle?: boolean;
  timeoutMs?: number;
}

export interface NormalizedS3Endpoint {
  origin: string;
  basePath: string;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
  normalizedPrefix: string; // e.g. '' or 'notes' (no leading/trailing '/')
  vaultPrefix: string; // e.g. 'cure-vault-v1' or 'notes/cure-vault-v1'
}

export interface S3TargetInput {
  endpoint: string;
  bucket: string;
  keyPrefix?: string | null;
  accessKeyId: string;
  vaultId?: string | null;
}

export interface S3ListObjectItem {
  key: string;
  size: number;
  etag: string | null;
  lastModified: string | null;
}

export interface S3ListObjectsV2Result {
  contents: S3ListObjectItem[];
  commonPrefixes: string[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
}

const textEncoder = new TextEncoder();

export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function inferDefaultForcePathStyle(parsedUrl: URL): boolean {
  const host = parsedUrl.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    host.startsWith('[') ||
    host.endsWith('.r2.cloudflarestorage.com') ||
    Boolean(parsedUrl.port)
  ) {
    return true;
  }
  if (host.endsWith('.amazonaws.com') || host.endsWith('.aliyuncs.com')) {
    return false;
  }
  return true;
}

export function normalizeS3Endpoint(cfg: {
  endpoint: string;
  bucket: string;
  region?: string | null;
  keyPrefix?: string | null;
  forcePathStyle?: boolean;
}): NormalizedS3Endpoint {
  const rawEndpoint = cfg.endpoint.trim();
  if (!rawEndpoint) throw new Error('S3 对象存储 Endpoint 地址不能为空');
  if (/<[^>]*>|你的\s*Account\s*ID|你的\s*账号\s*ID|your[_-]?account[_-]?id/i.test(rawEndpoint)) {
    throw new Error('请将 S3 Endpoint 中的示例占位符替换为真实的账号与域名地址');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    throw new Error('S3 Endpoint 地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('S3 Endpoint 地址必须以 http:// 或 https:// 开头');
  }
  if (parsed.username || parsed.password) {
    throw new Error('请勿在 S3 Endpoint URL 中内嵌密钥，请在 AccessKey 栏分别填写');
  }

  const bucket = cfg.bucket.trim();
  if (
    !bucket ||
    bucket === '.' ||
    bucket === '..' ||
    /[/\\\s\0\r\n?#:%@]/.test(bucket)
  ) {
    throw new Error('S3 存储桶（Bucket）名称无效');
  }

  const prefixSegs = (cfg.keyPrefix ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim().normalize('NFC'))
    .filter((s) => s.length > 0 && s !== '.');
  if (prefixSegs.some((s) => s === '..')) {
    throw new Error('S3 对象前缀不能包含上级路径 ".."');
  }
  if (
    prefixSegs.length > 0 &&
    prefixSegs[prefixSegs.length - 1]!.toLowerCase() === WEBDAV_VAULT_DIR_NAME
  ) {
    prefixSegs.pop();
  }

  const normalizedPrefix = prefixSegs.join('/');
  const vaultPrefix = normalizedPrefix
    ? `${normalizedPrefix}/${WEBDAV_VAULT_DIR_NAME}`
    : WEBDAV_VAULT_DIR_NAME;
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const region = (cfg.region ?? '').trim() || 'auto';
  const dnsSafeBucket = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/i.test(bucket);
  const forcePathStyle = !dnsSafeBucket ? true : (cfg.forcePathStyle ?? inferDefaultForcePathStyle(parsed));

  return {
    origin: parsed.origin,
    basePath,
    bucket,
    region,
    forcePathStyle,
    normalizedPrefix,
    vaultPrefix
  };
}

export function buildS3SyncTargetKey(input: S3TargetInput): string {
  const accessKey = input.accessKeyId.trim();
  if (!accessKey) throw new Error('S3 Access Key ID 不能为空');
  const norm = normalizeS3Endpoint({
    endpoint: input.endpoint,
    bucket: input.bucket,
    keyPrefix: input.keyPrefix
  });
  const cleanVault = input.vaultId?.trim();
  return cleanVault
    ? `s3|${norm.origin}|${norm.bucket}|/${norm.normalizedPrefix}|${accessKey}|${cleanVault}`
    : `s3|${norm.origin}|${norm.bucket}|/${norm.normalizedPrefix}|${accessKey}`;
}

async function hmacSha256Bytes(
  keyBytes: Uint8Array,
  message: string
): Promise<Uint8Array<ArrayBuffer>> {
  const ownedKey = new Uint8Array(keyBytes.byteLength);
  ownedKey.set(keyBytes);
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    ownedKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', cryptoKey, textEncoder.encode(message));
  return new Uint8Array(sig);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

export interface SignS3RequestParams {
  endpoint: NormalizedS3Endpoint;
  accessKeyId: string;
  secretAccessKey: string;
  method: S3HttpMethod;
  objectKey?: string; // omit for bucket-level ListObjectsV2
  query?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  now?: Date;
}

export async function buildSignedS3HttpRequest(
  params: SignS3RequestParams
): Promise<{ url: string; headers: Record<string, string>; body: Uint8Array | null }> {
  const baseUrl = new URL(params.endpoint.origin);
  const encodedBase = params.endpoint.basePath
    ? `/${params.endpoint.basePath
        .slice(1)
        .split('/')
        .filter(Boolean)
        .map(encodeRfc3986)
        .join('/')}`
    : '';
  const cleanKey = (params.objectKey ?? '').replace(/^\/+/, '');
  const encodedKey = cleanKey ? cleanKey.split('/').map(encodeRfc3986).join('/') : '';

  let host: string;
  let canonicalUri: string;
  if (params.endpoint.forcePathStyle) {
    host = baseUrl.host;
    canonicalUri = encodedKey
      ? `${encodedBase}/${encodeRfc3986(params.endpoint.bucket)}/${encodedKey}`
      : `${encodedBase}/${encodeRfc3986(params.endpoint.bucket)}`;
  } else {
    host = `${params.endpoint.bucket.toLowerCase()}.${baseUrl.host}`;
    canonicalUri = encodedKey ? `${encodedBase}/${encodedKey}` : encodedBase || '/';
  }

  const bodyBytes =
    params.body == null
      ? new Uint8Array(0)
      : typeof params.body === 'string'
        ? textEncoder.encode(params.body)
        : params.body;
  const payloadHash = await computeSha256Hex(bodyBytes);

  const now = params.now ?? new Date();
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);

  const queryPairs: Array<[string, string]> = [];
  if (params.query) {
    for (const [k, v] of Object.entries(params.query)) {
      if (v !== undefined) {
        queryPairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
      }
    }
  }
  queryPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const outHeaders: Record<string, string> = {};
  const canonicalHeaderMap = new Map<string, string>();
  canonicalHeaderMap.set('host', host);
  canonicalHeaderMap.set('x-amz-content-sha256', payloadHash);
  canonicalHeaderMap.set('x-amz-date', amzDate);

  outHeaders['x-amz-content-sha256'] = payloadHash;
  outHeaders['x-amz-date'] = amzDate;

  if (params.headers) {
    for (const [k, v] of Object.entries(params.headers)) {
      const cleanVal = v.trim();
      outHeaders[k] = cleanVal;
      const lower = k.toLowerCase();
      if (
        lower === 'content-type' ||
        lower === 'if-none-match' ||
        lower.startsWith('x-amz-')
      ) {
        canonicalHeaderMap.set(lower, cleanVal.replace(/\s+/g, ' '));
      }
    }
  }

  const signedHeaderNames = [...canonicalHeaderMap.keys()].sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${canonicalHeaderMap.get(name)!}\n`)
    .join('');
  const signedHeadersStr = signedHeaderNames.join(';');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersStr,
    payloadHash
  ].join('\n');

  const canonicalReqHash = await computeSha256Hex(textEncoder.encode(canonicalRequest));
  const credentialScope = `${dateStamp}/${params.endpoint.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, canonicalReqHash].join('\n');

  const kDate = await hmacSha256Bytes(textEncoder.encode(`AWS4${params.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256Bytes(kDate, params.endpoint.region);
  const kService = await hmacSha256Bytes(kRegion, 's3');
  const kSigning = await hmacSha256Bytes(kService, 'aws4_request');
  const signature = bytesToHex(await hmacSha256Bytes(kSigning, stringToSign));

  outHeaders['Authorization'] =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId.trim()}/${credentialScope}, SignedHeaders=${signedHeadersStr}, Signature=${signature}`;

  const url = `${baseUrl.protocol}//${host}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  return {
    url,
    headers: outHeaders,
    body: bodyBytes.byteLength > 0 ? bodyBytes : null
  };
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

function extractTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${tag}\\s*>`, 'i');
  const m = re.exec(xml);
  return m ? decodeXmlEntities(m[1]!).trim() : null;
}

function extractAllBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${tag}\\s*>`, 'gi');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out.push(m[1]!);
  return out;
}

export function parseS3ListObjectsV2Xml(xml: string): S3ListObjectsV2Result {
  const cleaned = xml.replace(/<!--[\s\S]*?-->/g, '');
  const isTruncated = /^true$/i.test(extractTag(cleaned, 'IsTruncated') ?? 'false');
  const nextContinuationToken = extractTag(cleaned, 'NextContinuationToken');

  const contents: S3ListObjectItem[] = [];
  for (const block of extractAllBlocks(cleaned, 'Contents')) {
    const key = extractTag(block, 'Key');
    if (!key) continue;
    const rawSize = extractTag(block, 'Size');
    const size = rawSize && /^\d+$/.test(rawSize) ? Number.parseInt(rawSize, 10) : 0;
    contents.push({
      key: key.normalize('NFC'),
      size,
      etag: extractTag(block, 'ETag'),
      lastModified: extractTag(block, 'LastModified')
    });
  }

  const commonPrefixes: string[] = [];
  for (const block of extractAllBlocks(cleaned, 'CommonPrefixes')) {
    const p = extractTag(block, 'Prefix');
    if (p) commonPrefixes.push(p.normalize('NFC'));
  }

  return { contents, commonPrefixes, isTruncated, nextContinuationToken };
}

export function createFetchS3Transport(fetchFn: typeof fetch = globalThis.fetch): S3HttpTransport {
  return {
    async request(req: S3HttpRequest): Promise<S3HttpResponse> {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), req.timeoutMs ?? 30_000);
      try {
        let bodyInit: BodyInit | undefined;
        if (typeof req.body === 'string') bodyInit = req.body;
        else if (req.body instanceof Uint8Array) {
          const copy = new Uint8Array(req.body.byteLength);
          copy.set(req.body);
          bodyInit = copy;
        }
        const res = await fetchFn(req.url, {
          method: req.method,
          headers: req.headers,
          body: bodyInit,
          signal: ctrl.signal
        });
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const body =
          req.method === 'HEAD' ? new Uint8Array(0) : new Uint8Array(await res.arrayBuffer());
        return { status: res.status, headers, body };
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
