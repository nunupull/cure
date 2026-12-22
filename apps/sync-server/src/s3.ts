import crypto from 'node:crypto';

export interface S3Config {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  keyPrefix: string;
}

export interface PresignS3Params {
  method: 'HEAD' | 'PUT' | 'GET';
  key: string;
  expiresSec?: number;
  now?: Date;
}

const DEFAULT_EXPIRES_SEC = 300;
const MIN_EXPIRES_SEC = 10;
const MAX_EXPIRES_SEC = 3600;

export function parseS3ConfigFromEnv(env: Record<string, string | undefined>): S3Config | null {
  const endpoint = env.CURE_S3_ENDPOINT?.trim() ?? '';
  const bucket = env.CURE_S3_BUCKET?.trim() ?? '';
  const accessKeyId = env.CURE_S3_ACCESS_KEY_ID?.trim() ?? '';
  const secretAccessKey = env.CURE_S3_SECRET_ACCESS_KEY?.trim() ?? '';

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }

  return {
    endpoint,
    bucket,
    region: env.CURE_S3_REGION?.trim() || 'auto',
    accessKeyId,
    secretAccessKey,
    forcePathStyle: env.CURE_S3_FORCE_PATH_STYLE !== 'false',
    keyPrefix: (env.CURE_S3_KEY_PREFIX || 'cure-blobs/').replace(/^\/+/, '')
  };
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3Path(rawPath: string): string {
  return rawPath.split('/').map(encodeRfc3986).join('/');
}

function encodeExistingPathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  if (!trimmed) return '';
  return `/${trimmed
    .slice(1)
    .split('/')
    .map((segment) => {
      try {
        return encodeRfc3986(decodeURIComponent(segment));
      } catch {
        return encodeRfc3986(segment);
      }
    })
    .join('/')}`;
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

export function presignS3Url(cfg: S3Config, params: PresignS3Params): string {
  const baseUrl = new URL(cfg.endpoint);
  const encodedBasePath = encodeExistingPathname(baseUrl.pathname);
  const cleanKey = params.key.replace(/^\/+/, '');
  const encodedKey = encodeS3Path(cleanKey);

  let host: string;
  let canonicalUri: string;
  if (cfg.forcePathStyle) {
    host = baseUrl.host;
    canonicalUri = `${encodedBasePath}/${encodeRfc3986(cfg.bucket)}/${encodedKey}`;
  } else {
    host = `${cfg.bucket.toLowerCase()}.${baseUrl.host}`;
    canonicalUri = `${encodedBasePath}/${encodedKey}`;
  }

  const now = params.now ?? new Date();
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);

  const rawExpires = params.expiresSec ?? DEFAULT_EXPIRES_SEC;
  const expiresSec = Math.max(
    MIN_EXPIRES_SEC,
    Math.min(MAX_EXPIRES_SEC, Math.floor(Number.isFinite(rawExpires) ? rawExpires : DEFAULT_EXPIRES_SEC))
  );

  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const signedHeaders = 'host';
  const queryEntries: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${cfg.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresSec)],
    ['X-Amz-SignedHeaders', signedHeaders]
  ];

  const canonicalQuery = queryEntries
    .map(([k, v]): [string, string] => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD'
  ].join('\n');

  const canonicalRequestHash = crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, canonicalRequestHash].join('\n');

  const kDate = hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, cfg.region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  return `${baseUrl.protocol}//${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
