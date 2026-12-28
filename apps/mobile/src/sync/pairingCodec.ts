/**
 * 1-tap `cure-sync://v1/<base64url>` & Desktop LAN QR URL parser for Cure Mobile.
 * Compatible with `@cure/sync-protocol`'s `encodeSyncPairingBundle` / `decodeSyncPairingBundle`
 * (`{ v: 1, profile: { kind: 'cure-server' | 'webdav' | 'lan-bridge', ... } }`) as well as
 * flat bundles and Desktop LAN QR links (`http://192.168.x.x:47821/?pair=<token>`).
 */

import { base64ToBytes, bytesToBase64, decodeSyncPairingBundle } from '@cure/sync-protocol';
import type { MobileE2eeEpoch } from './offlineVaultCache';

export interface ParsedE2eeBundle {
  enabled: boolean;
  passphrase?: string;
  salt?: string;
  previousEpochs?: MobileE2eeEpoch[];
}

export type ParsedMobilePairing =
  | {
      ok: true;
      profile: 'cure-server';
      serverUrl: string;
      username?: string;
      password?: string;
      accessToken?: string;
      refreshToken?: string;
      vaultId?: string;
      e2ee?: ParsedE2eeBundle;
    }
  | {
      ok: true;
      profile: 'webdav';
      serverUrl: string;
      username: string;
      password?: string;
      remotePath: string;
      e2ee?: ParsedE2eeBundle;
    }
  | {
      ok: true;
      profile: 's3';
      endpoint: string;
      bucket: string;
      region: string;
      accessKeyId: string;
      secretAccessKey?: string;
      keyPrefix: string;
      forcePathStyle?: boolean;
      e2ee?: ParsedE2eeBundle;
    }
  | {
      ok: true;
      profile: 'lan-bridge';
      serverUrl: string;
      token: string;
    }
  | {
      ok: false;
      error: string;
    };

const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

function fromBase64Url(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const b64 = padded + '='.repeat(padLen);
  return utf8Decoder.decode(base64ToBytes(b64));
}

export function encodeMobilePairingBundle(payload: Record<string, unknown>): string {
  const b64 = bytesToBase64(utf8Encoder.encode(JSON.stringify(payload)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `cure-sync://v1/${b64}`;
}

function cleanHttpUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function parsePreviousEpochs(raw: unknown): MobileE2eeEpoch[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MobileE2eeEpoch[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const salt = typeof rec.salt === 'string' ? rec.salt.trim() : '';
    const keyId = typeof rec.keyId === 'string' ? rec.keyId.trim() : '';
    const passphrase = typeof rec.passphrase === 'string' ? rec.passphrase : undefined;
    if (!salt || (!keyId && !passphrase)) continue;
    out.push({ ...(passphrase ? { passphrase } : {}), salt, keyId });
  }
  return out.length > 0 ? out.slice(0, 8) : undefined;
}

function extractE2ee(obj: Record<string, unknown>): ParsedE2eeBundle | undefined {
  const sub =
    typeof obj.e2ee === 'object' && obj.e2ee !== null
      ? (obj.e2ee as Record<string, unknown>)
      : null;
  if (sub) {
    const enabled = Boolean(sub.enabled ?? (sub.passphrase || sub.salt));
    if (!enabled) return { enabled: false };
    const previousEpochs = parsePreviousEpochs(sub.previousEpochs);
    return {
      enabled: true,
      passphrase: typeof sub.passphrase === 'string' ? sub.passphrase : undefined,
      salt: typeof sub.salt === 'string' ? sub.salt : undefined,
      ...(previousEpochs ? { previousEpochs } : {})
    };
  }
  if (obj.encryptionMode === 'e2ee' || typeof obj.e2eePassphrase === 'string') {
    return {
      enabled: true,
      passphrase: typeof obj.e2eePassphrase === 'string' ? obj.e2eePassphrase : undefined,
      salt: typeof obj.e2eeSalt === 'string' ? obj.e2eeSalt : undefined
    };
  }
  return undefined;
}

function extractLanOriginAndToken(rawUrl: string, explicitToken?: string): {
  originUrl: string;
  token: string;
} {
  let token = (explicitToken ?? '').trim();
  let originUrl = cleanHttpUrl(rawUrl);
  try {
    const parsedUrl = new URL(rawUrl);
    if (!token) {
      token = (
        parsedUrl.searchParams.get('pair') ??
        parsedUrl.searchParams.get('token') ??
        ''
      ).trim();
    }
    originUrl = `${parsedUrl.protocol}//${parsedUrl.host}`;
  } catch {
    // keep rawUrl
  }
  return { originUrl, token };
}

export function parseMobilePairingInput(rawInput: string): ParsedMobilePairing {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: '请先粘贴同步配置码或局域网配对链接' };
  }

  const syncSchemeMatch = /(cure-sync:\/\/v1\/([A-Za-z0-9+/_=-]+))/i.exec(trimmed);
  if (syncSchemeMatch) {
    const fullUri = syncSchemeMatch[1]!;
    const encodedBody = syncSchemeMatch[2]!;

    // 1a. Try canonical `@cure/sync-protocol` SyncPairingBundle schema first
    try {
      const canonical = decodeSyncPairingBundle(fullUri);
      const p = canonical.profile;
      if (p.kind === 'lan-bridge') {
        const { originUrl, token } = extractLanOriginAndToken(p.url, p.token);
        if (!token) {
          return { ok: false, error: '局域网配置码未包含配对密钥，请在桌面端勾选包含密钥后重新复制' };
        }
        return { ok: true, profile: 'lan-bridge', serverUrl: originUrl, token };
      }
      if (p.kind === 'webdav') {
        const remoteRaw = (p.remotePath ?? '/CureSync').trim() || '/CureSync';
        const prevEpochs = parsePreviousEpochs((p.e2ee as Record<string, unknown> | undefined)?.previousEpochs);
        return {
          ok: true,
          profile: 'webdav',
          serverUrl: cleanHttpUrl(p.url),
          username: p.username.trim(),
          password: p.password,
          remotePath: remoteRaw.startsWith('/') ? remoteRaw : `/${remoteRaw}`,
          e2ee: p.e2ee
            ? {
                enabled: p.e2ee.enabled,
                passphrase: p.e2ee.passphrase,
                salt: p.e2ee.salt,
                ...(prevEpochs ? { previousEpochs: prevEpochs } : {})
              }
            : undefined
        };
      }
      if (p.kind === 's3') {
        const prevEpochs = parsePreviousEpochs((p.e2ee as Record<string, unknown> | undefined)?.previousEpochs);
        return {
          ok: true,
          profile: 's3',
          endpoint: cleanHttpUrl(p.endpoint),
          bucket: p.bucket.trim(),
          region: (p.region ?? 'auto').trim() || 'auto',
          accessKeyId: p.accessKeyId.trim(),
          secretAccessKey: p.secretAccessKey,
          keyPrefix: (p.keyPrefix ?? '').trim(),
          forcePathStyle: p.forcePathStyle,
          e2ee: p.e2ee
            ? {
                enabled: p.e2ee.enabled,
                passphrase: p.e2ee.passphrase,
                salt: p.e2ee.salt,
                ...(prevEpochs ? { previousEpochs: prevEpochs } : {})
              }
            : undefined
        };
      }
      const prevEpochs = parsePreviousEpochs((p.e2ee as Record<string, unknown> | undefined)?.previousEpochs);
      return {
        ok: true,
        profile: 'cure-server',
        serverUrl: cleanHttpUrl(p.serverUrl),
        username: p.username?.trim(),
        password: p.password,
        accessToken: p.accessToken,
        refreshToken: p.refreshToken,
        vaultId: p.vaultId,
        e2ee: p.e2ee
          ? {
              enabled: p.e2ee.enabled,
              passphrase: p.e2ee.passphrase,
              salt: p.e2ee.salt,
              ...(prevEpochs ? { previousEpochs: prevEpochs } : {})
            }
          : undefined
      };
    } catch {
      // Fall through to flexible flat/nested JSON parser
    }

    // 1b. Flexible flat or nested JSON bundle fallback
    try {
      const jsonStr = fromBase64Url(encodedBody);
      const outer = JSON.parse(jsonStr) as Record<string, unknown>;
      const obj =
        typeof outer.profile === 'object' && outer.profile !== null
          ? (outer.profile as Record<string, unknown>)
          : outer;
      const rawProfile = String(obj.kind ?? obj.profile ?? obj.mode ?? obj.type ?? '').toLowerCase();
      const rawUrl = cleanHttpUrl(
        String(obj.serverUrl ?? obj.url ?? obj.endpoint ?? obj.baseUrl ?? '')
      );
      if (!/^https?:\/\//i.test(rawUrl)) {
        return { ok: false, error: '配置码中的服务器地址无效' };
      }

      if (rawProfile.includes('lan') || rawProfile.includes('bridge')) {
        const { originUrl, token } = extractLanOriginAndToken(
          rawUrl,
          String(obj.token ?? obj.pairToken ?? '')
        );
        if (!token) return { ok: false, error: '局域网配置码缺少配对密钥' };
        return { ok: true, profile: 'lan-bridge', serverUrl: originUrl, token };
      }

      if (rawProfile === 's3' || rawProfile.includes('s3') || typeof obj.bucket === 'string') {
        const bucket = String(obj.bucket ?? '').trim();
        const accessKeyId = String(obj.accessKeyId ?? obj.accessKey ?? '').trim();
        if (!bucket || !accessKeyId) {
          return { ok: false, error: 'S3 配置码缺少 Bucket 或 Access Key ID' };
        }
        return {
          ok: true,
          profile: 's3',
          endpoint: rawUrl,
          bucket,
          region: String(obj.region ?? 'auto').trim() || 'auto',
          accessKeyId,
          secretAccessKey:
            typeof obj.secretAccessKey === 'string' ? obj.secretAccessKey : undefined,
          keyPrefix: String(obj.keyPrefix ?? obj.prefix ?? '').trim(),
          forcePathStyle:
            typeof obj.forcePathStyle === 'boolean' ? obj.forcePathStyle : undefined,
          e2ee: extractE2ee(obj)
        };
      }

      if (rawProfile.includes('webdav') || rawProfile === 'dav') {
        const username = String(obj.username ?? obj.user ?? '').trim();
        const password = typeof obj.password === 'string' ? obj.password : undefined;
        const remoteRaw = String(obj.remotePath ?? obj.remoteDir ?? obj.folder ?? '/CureSync').trim();
        return {
          ok: true,
          profile: 'webdav',
          serverUrl: rawUrl,
          username,
          password,
          remotePath: remoteRaw.startsWith('/') ? remoteRaw : `/${remoteRaw}`,
          e2ee: extractE2ee(obj)
        };
      }

      return {
        ok: true,
        profile: 'cure-server',
        serverUrl: rawUrl,
        username: typeof obj.username === 'string' ? obj.username.trim() : undefined,
        password: typeof obj.password === 'string' ? obj.password : undefined,
        accessToken: typeof obj.accessToken === 'string' ? obj.accessToken : undefined,
        refreshToken: typeof obj.refreshToken === 'string' ? obj.refreshToken : undefined,
        vaultId: typeof obj.vaultId === 'string' ? obj.vaultId : undefined,
        e2ee: extractE2ee(obj)
      };
    } catch {
      return { ok: false, error: '同步配置码格式损坏，请从桌面端重新复制' };
    }
  }

  // 2. Desktop LAN QR URL (`http://192.168.1.105:47821/?pair=<token>`)
  const httpMatch = /https?:\/\/[^\s"'<>]+/i.exec(trimmed);
  if (httpMatch) {
    const { originUrl, token } = extractLanOriginAndToken(httpMatch[0]!);
    if (token) {
      return { ok: true, profile: 'lan-bridge', serverUrl: originUrl, token };
    }
  }

  return {
    ok: false,
    error: '未识别出有效的 cure-sync://v1/ 配置码或桌面局域网配对链接'
  };
}
