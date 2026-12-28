/**
 * Shareable sync pairing URI bundle (`cure-sync://v1/<base64url>` with safe secret stripping
 * by default) and ready-to-run `docker-compose.yml` generator for self-hosting `apps/sync-server`.
 */

import { z } from 'zod';
import { base64ToBytes, bytesToBase64 } from './e2ee';

export const SYNC_PAIRING_URI_PREFIX = 'cure-sync://v1/';

const HttpUrlStringSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((val) => {
    try {
      const u = new URL(val);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'URL 必须以 http:// 或 https:// 开头');

export const CureSyncE2eeEpochSchema = z.object({
  salt: z.string().min(1).max(256),
  keyId: z.string().min(1).max(64),
  passphrase: z.string().max(512).optional()
});
export type CureSyncE2eeEpoch = z.infer<typeof CureSyncE2eeEpochSchema>;

export const CureSyncE2eeBundleSchema = z.object({
  enabled: z.boolean(),
  salt: z.string().max(256).optional(),
  keyId: z.string().max(64).optional(),
  passphrase: z.string().max(512).optional(),
  previousEpochs: z.array(CureSyncE2eeEpochSchema).max(8).optional()
});
export type CureSyncE2eeBundle = z.infer<typeof CureSyncE2eeBundleSchema>;

export const CureServerPairingProfileSchema = z.object({
  kind: z.literal('cure-server'),
  serverUrl: HttpUrlStringSchema,
  username: z.string().max(128).optional(),
  vaultId: z.string().max(128).optional(),
  accessToken: z.string().max(4096).optional(),
  refreshToken: z.string().max(4096).optional(),
  password: z.string().max(512).optional(),
  e2ee: CureSyncE2eeBundleSchema.optional()
});
export type CureServerPairingProfile = z.infer<typeof CureServerPairingProfileSchema>;

export const WebDavPairingProfileSchema = z.object({
  kind: z.literal('webdav'),
  url: HttpUrlStringSchema,
  remotePath: z.string().max(512).optional(),
  username: z.string().min(1).max(256),
  vaultId: z.string().max(128).optional(),
  password: z.string().max(512).optional(),
  e2ee: CureSyncE2eeBundleSchema.optional()
});
export type WebDavPairingProfile = z.infer<typeof WebDavPairingProfileSchema>;

export const LanBridgePairingProfileSchema = z.object({
  kind: z.literal('lan-bridge'),
  url: HttpUrlStringSchema,
  urls: z.array(HttpUrlStringSchema).max(16).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  token: z.string().max(512).optional()
});
export type LanBridgePairingProfile = z.infer<typeof LanBridgePairingProfileSchema>;

export const S3PairingProfileSchema = z.object({
  kind: z.literal('s3'),
  endpoint: HttpUrlStringSchema,
  bucket: z.string().min(1).max(256),
  region: z.string().max(128).optional(),
  accessKeyId: z.string().min(1).max(256),
  secretAccessKey: z.string().max(512).optional(),
  keyPrefix: z.string().max(512).optional(),
  forcePathStyle: z.boolean().optional(),
  vaultId: z.string().max(128).optional(),
  e2ee: CureSyncE2eeBundleSchema.optional()
});
export type S3PairingProfile = z.infer<typeof S3PairingProfileSchema>;

export const SyncPairingProfileSchema = z.discriminatedUnion('kind', [
  CureServerPairingProfileSchema,
  WebDavPairingProfileSchema,
  LanBridgePairingProfileSchema,
  S3PairingProfileSchema
]);
export type SyncPairingProfile = z.infer<typeof SyncPairingProfileSchema>;

export const SyncPairingBundleSchema = z.object({
  v: z.literal(1),
  issuedAt: z.number().int().nonnegative(),
  secretsIncluded: z.boolean(),
  deviceLabel: z.string().max(120).optional(),
  profile: SyncPairingProfileSchema
});
export type SyncPairingBundle = z.infer<typeof SyncPairingBundleSchema>;

export interface EncodeSyncPairingOptions {
  includeSecrets?: boolean;
  issuedAt?: number;
  deviceLabel?: string;
}

export interface EncodeSyncPairingCombinedInput extends EncodeSyncPairingOptions {
  profile: SyncPairingProfile;
}

function sanitizeE2eeBundle(
  e2ee: CureSyncE2eeBundle | undefined,
  includeSecrets: boolean
): CureSyncE2eeBundle | undefined {
  if (!e2ee) return undefined;
  const { passphrase, previousEpochs, ...publicRest } = e2ee;
  const cleanPrevious =
    previousEpochs && previousEpochs.length > 0
      ? previousEpochs.slice(0, 8).map(({ passphrase: epPass, ...epRest }) =>
          includeSecrets && epPass ? { ...epRest, passphrase: epPass } : epRest
        )
      : undefined;
  return {
    ...publicRest,
    ...(includeSecrets && passphrase ? { passphrase } : {}),
    ...(cleanPrevious ? { previousEpochs: cleanPrevious } : {})
  };
}

function stripLanUrlPairQuery(rawUrl: string, includeSecrets: boolean): string {
  if (includeSecrets) return rawUrl;
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete('pair');
    u.searchParams.delete('token');
    return u.toString();
  } catch {
    return rawUrl;
  }
}

function sanitizeProfileSecrets(
  profile: SyncPairingProfile,
  includeSecrets: boolean
): SyncPairingProfile {
  if (profile.kind === 'cure-server') {
    const { accessToken, refreshToken, password, e2ee, ...rest } = profile;
    const cleanE2ee = sanitizeE2eeBundle(e2ee, includeSecrets);
    return {
      ...rest,
      ...(cleanE2ee ? { e2ee: cleanE2ee } : {}),
      ...(includeSecrets && accessToken ? { accessToken } : {}),
      ...(includeSecrets && refreshToken ? { refreshToken } : {}),
      ...(includeSecrets && password ? { password } : {})
    };
  }
  if (profile.kind === 'webdav') {
    const { password, e2ee, ...rest } = profile;
    const cleanE2ee = sanitizeE2eeBundle(e2ee, includeSecrets);
    return {
      ...rest,
      ...(cleanE2ee ? { e2ee: cleanE2ee } : {}),
      ...(includeSecrets && password ? { password } : {})
    };
  }
  if (profile.kind === 's3') {
    const { secretAccessKey, e2ee, ...rest } = profile;
    const cleanE2ee = sanitizeE2eeBundle(e2ee, includeSecrets);
    return {
      ...rest,
      ...(cleanE2ee ? { e2ee: cleanE2ee } : {}),
      ...(includeSecrets && secretAccessKey ? { secretAccessKey } : {})
    };
  }
  const { token, url, urls, ...rest } = profile;
  return {
    ...rest,
    url: stripLanUrlPairQuery(url, includeSecrets),
    ...(urls ? { urls: urls.map((u) => stripLanUrlPairQuery(u, includeSecrets)) } : {}),
    ...(includeSecrets && token ? { token } : {})
  };
}

function toBase64Url(utf8Text: string): string {
  const bytes = new TextEncoder().encode(utf8Text);
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(b64url: string): string {
  if (!b64url || !/^[A-Za-z0-9_-]+$/.test(b64url)) {
    throw new Error('同步配对码编码字符无效');
  }
  const mod = b64url.length % 4;
  if (mod === 1) {
    throw new Error('同步配对码长度不完整或已被截断');
  }
  const padded =
    b64url.replace(/-/g, '+').replace(/_/g, '/') + (mod === 0 ? '' : '='.repeat(4 - mod));
  const bytes = base64ToBytes(padded);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Encode a portable `cure-sync://v1/<base64url>` pairing string.
 * By default `includeSecrets` is `false` (stripping tokens, passwords, and E2EE passphrases).
 * Pass `{ includeSecrets: true }` explicitly ONLY for local device QR / clipboard 1-step pairing.
 */
export function encodeSyncPairingBundle(
  profile: SyncPairingProfile,
  options?: EncodeSyncPairingOptions
): string;
export function encodeSyncPairingBundle(input: EncodeSyncPairingCombinedInput): string;
export function encodeSyncPairingBundle(
  profileOrInput: SyncPairingProfile | EncodeSyncPairingCombinedInput,
  maybeOptions?: EncodeSyncPairingOptions
): string {
  const isCombined = 'profile' in profileOrInput;
  const rawProfile = isCombined ? profileOrInput.profile : profileOrInput;
  const opts: EncodeSyncPairingOptions = isCombined ? profileOrInput : (maybeOptions ?? {});
  const includeSecrets = opts.includeSecrets === true;

  const validatedProfile = SyncPairingProfileSchema.parse(rawProfile);
  const sanitizedProfile = sanitizeProfileSecrets(validatedProfile, includeSecrets);

  const bundle: SyncPairingBundle = {
    v: 1,
    issuedAt: opts.issuedAt ?? Date.now(),
    secretsIncluded: includeSecrets,
    ...(opts.deviceLabel?.trim() ? { deviceLabel: opts.deviceLabel.trim() } : {}),
    profile: sanitizedProfile
  };

  return `${SYNC_PAIRING_URI_PREFIX}${toBase64Url(JSON.stringify(bundle))}`;
}

export function decodeSyncPairingBundle(rawUri: string): SyncPairingBundle {
  const trimmed = rawUri.trim();
  if (!trimmed) {
    throw new Error('同步配对码不能为空');
  }
  if (!trimmed.toLowerCase().startsWith(SYNC_PAIRING_URI_PREFIX)) {
    throw new Error('无法识别的同步配对码，请确认以 cure-sync://v1/ 开头');
  }
  const encodedPart = trimmed.slice(SYNC_PAIRING_URI_PREFIX.length).trim();
  let jsonText: string;
  try {
    jsonText = fromBase64Url(encodedPart);
  } catch {
    throw new Error('同步配对码已损坏或复制不完整，请重新生成并复制');
  }

  let rawObj: unknown;
  try {
    rawObj = JSON.parse(jsonText);
  } catch {
    throw new Error('同步配对码内容无法解析为有效的配置数据');
  }

  const parsed = SyncPairingBundleSchema.safeParse(rawObj);
  if (!parsed.success) {
    throw new Error('同步配对码版本不受支持或字段不合法');
  }

  const data = parsed.data;
  return {
    ...data,
    profile: sanitizeProfileSecrets(data.profile, data.secretsIncluded)
  };
}

export interface SelfHostDockerComposeOptions {
  port?: number;
  allowSignup?: boolean;
  publicDomain?: string | null;
}

function generateRandomHex(byteLength: number): string {
  const buf = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    out += buf[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function normalizePublicDomainOrigin(rawDomain?: string | null): string | null {
  const trimmed = (rawDomain ?? '').trim();
  if (!trimmed) return null;
  if (/[\r\n"'`\\]/.test(trimmed)) {
    throw new Error('公开域名包含非法字符');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('公开域名格式无效（示例：sync.example.com）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('公开域名仅支持 http 或 https 协议');
  }
  return parsed.origin;
}

export function generateSelfHostDockerCompose(options?: SelfHostDockerComposeOptions): string {
  const rawPort = options?.port ?? 8787;
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error('服务端口号必须是 1 到 65535 之间的整数');
  }
  const allowSignup = options?.allowSignup ?? true;
  const publicOrigin = normalizePublicDomainOrigin(options?.publicDomain);
  const generatedJwtSecret = generateRandomHex(32);

  const portMapping = publicOrigin ? `127.0.0.1:${rawPort}:8787` : `${rawPort}:8787`;
  const lines: string[] = [
    '# Cure 自托管同步服务端一键部署配置 (docker compose up -d)',
    ...(publicOrigin
      ? [`# 已绑定本机回环端口 127.0.0.1:${rawPort}，请将反向代理 (${publicOrigin}) 转发至该端口`]
      : [`# 已监听主机端口 ${rawPort}，局域网设备可直连 http://<主机IP>:${rawPort}`]),
    'services:',
    '  cure-sync:',
    '    image: ghcr.io/nunupull/cure-sync-server:latest',
    '    # 若从仓库源码本地构建，可取消下面三行注释并注释掉上方 image 行：',
    '    # build:',
    '    #   context: .',
    '    #   dockerfile: apps/sync-server/Dockerfile',
    '    container_name: cure-sync',
    '    restart: unless-stopped',
    '    ports:',
    `      - "${portMapping}"`,
    '    environment:',
    '      PORT: "8787"',
    '      CURE_DATA_DIR: "/data"',
    `      CURE_JWT_SECRET: "\${CURE_JWT_SECRET:-${generatedJwtSecret}}"`,
    `      CURE_ALLOW_SIGNUP: "${allowSignup ? 'true' : 'false'}"`,
    ...(publicOrigin
      ? [
          `      CURE_CORS_ORIGIN: "${publicOrigin}"`,
          '      CURE_TRUST_PROXY: "loopback"'
        ]
      : []),
    '      CURE_MAX_BLOB_BYTES: "268435456"',
    '    volumes:',
    '      - cure_sync_data:/data',
    '    healthcheck:',
    '      test: ["CMD", "node", "-e", "fetch(\'http://127.0.0.1:\' + (process.env.PORT || 8787) + \'/health\').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]',
    '      interval: 30s',
    '      timeout: 5s',
    '      start_period: 10s',
    '      retries: 3',
    '',
    'volumes:',
    '  cure_sync_data:',
    ''
  ];

  return lines.join('\n');
}
