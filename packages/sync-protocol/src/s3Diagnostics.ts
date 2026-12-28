/**
 * Human-friendly connection diagnostics for S3-Compatible object storage
 * (Cloudflare R2, MinIO, Aliyun OSS, Backblaze B2, AWS S3).
 */

import type { SyncEndpointDiagnostic } from './diagnostics';
import { S3VaultManifestSchema } from './s3Client';
import {
  buildSignedS3HttpRequest,
  normalizeS3Endpoint,
  type S3ConnectionConfig,
  type S3HttpTransport
} from './s3SigV4';

const textDecoder = new TextDecoder();

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function classifyS3NetworkError(err: unknown): {
  code: 'TIMEOUT' | 'TLS_ERROR' | 'NETWORK_UNREACHABLE';
  humanMessage: string;
} {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  if (name === 'AbortError' || /timeout|timed?\s*out|ETIMEDOUT/i.test(msg)) {
    return {
      code: 'TIMEOUT',
      humanMessage: '连接超时，请检查 S3 Endpoint 地址、端口映射或防火墙设置'
    };
  }
  if (/CERT_|SSL|TLS|certificate|unable to verify/i.test(msg)) {
    return {
      code: 'TLS_ERROR',
      humanMessage: 'HTTPS 证书校验失败，请检查域名证书是否有效或是否误填了 https://'
    };
  }
  return {
    code: 'NETWORK_UNREACHABLE',
    humanMessage: '无法连接到 S3 对象存储服务，请确认地址正确且当前网络可达'
  };
}

export async function diagnoseS3Endpoint(
  config: S3ConnectionConfig,
  transport: S3HttpTransport
): Promise<SyncEndpointDiagnostic> {
  const rawEndpoint = config.endpoint.trim();
  if (!rawEndpoint) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: true,
      writable: null,
      errorCode: 'INVALID_URL',
      humanMessage: '请输入 S3 对象存储 Endpoint 地址（例如 https://<账号ID>.r2.cloudflarestorage.com）'
    };
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawEndpoint)) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: true,
      writable: null,
      errorCode: 'UNSUPPORTED_PROTOCOL',
      humanMessage: 'S3 Endpoint 地址必须以 http:// 或 https:// 开头'
    };
  }

  let endpoint: ReturnType<typeof normalizeS3Endpoint>;
  try {
    endpoint = normalizeS3Endpoint(config);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'S3 配置参数无效';
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: true,
      writable: null,
      errorCode: /^https?:\/\//i.test(rawEndpoint) ? 'INVALID_URL' : 'UNSUPPORTED_PROTOCOL',
      humanMessage: msg
    };
  }

  const accessKeyId = config.accessKeyId.trim();
  const secretAccessKey = config.secretAccessKey.trim();
  if (!accessKeyId || !secretAccessKey) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: true,
      writable: false,
      errorCode: 'AUTH_FAILED',
      humanMessage: '请填写完整的 Access Key ID 与 Secret Access Key'
    };
  }

  const timeoutMs = config.timeoutMs ?? 8000;
  const start = nowMs();
  const sendSigned = async (params: {
    method: 'GET' | 'PUT' | 'HEAD';
    objectKey?: string;
    query?: Record<string, string | undefined>;
    headers?: Record<string, string>;
    body?: string | null;
  }) => {
    const signed = await buildSignedS3HttpRequest({
      endpoint,
      accessKeyId,
      secretAccessKey,
      method: params.method,
      objectKey: params.objectKey,
      query: params.query,
      headers: params.headers,
      body: params.body
    });
    return transport.request({
      method: params.method,
      url: signed.url,
      headers: signed.headers,
      body: signed.body,
      timeoutMs
    });
  };

  try {
    const listRes = await sendSigned({
      method: 'GET',
      query: { 'list-type': '2', prefix: `${endpoint.vaultPrefix}/`, 'max-keys': '1' }
    });
    const latencyMs = Math.max(1, Math.round(nowMs() - start));
    const rawServerHdr = listRes.headers['server'] ?? null;
    const serverVersion = rawServerHdr ? rawServerHdr.trim().slice(0, 64) : 'S3-Compatible';

    if (listRes.status === 401 || listRes.status === 403) {
      const errXml = textDecoder.decode(listRes.body);
      const isSig = /SignatureDoesNotMatch|InvalidAccessKeyId/i.test(errXml);
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: true,
        writable: false,
        errorCode: isSig || listRes.status === 401 ? 'AUTH_FAILED' : 'FORBIDDEN',
        humanMessage: isSig
          ? 'S3 密钥或签名校验失败（请检查 AccessKey、SecretKey 与 Region；Cloudflare R2 Region 填 auto）'
          : 'S3 存储桶访问被拒绝（HTTP 403），请确认该密钥拥有此 Bucket 的列举与读写权限'
      };
    }
    if (listRes.status === 404) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: true,
        writable: false,
        errorCode: 'NOT_FOUND',
        humanMessage: `未找到名为 "${endpoint.bucket}" 的 S3 存储桶（HTTP 404），请先在控制台创建该存储桶`
      };
    }
    if (listRes.status >= 500) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: true,
        writable: false,
        errorCode: 'SERVER_ERROR',
        humanMessage: `S3 对象存储返回服务端错误（HTTP ${listRes.status}）`
      };
    }
    if (listRes.status < 200 || listRes.status >= 300) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: true,
        writable: false,
        errorCode: 'SERVER_ERROR',
        humanMessage: `S3 对象存储响应异常（HTTP ${listRes.status}）`
      };
    }

    const probePut = await sendSigned({
      method: 'PUT',
      objectKey: `${endpoint.vaultPrefix}/probe.json`,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ format: 'cure-s3-probe-v1', checkedAt: Date.now() })
    });
    if (probePut.status < 200 || probePut.status >= 300) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: true,
        writable: false,
        errorCode: 'READ_ONLY',
        humanMessage: `S3 存储桶可列举但无法写入对象（HTTP ${probePut.status}），请赋予该密钥写入权限`
      };
    }

    let vaultInitialized = false;
    let vaultId: string | null = null;
    const manifestRes = await sendSigned({
      method: 'GET',
      objectKey: `${endpoint.vaultPrefix}/manifest.json`,
      headers: { Accept: 'application/json' }
    });
    if (manifestRes.status >= 200 && manifestRes.status < 300) {
      try {
        const parsed = S3VaultManifestSchema.safeParse(
          JSON.parse(textDecoder.decode(manifestRes.body))
        );
        if (parsed.success) {
          vaultInitialized = true;
          vaultId = parsed.data.vaultId;
        }
      } catch {
        // ignore malformed manifest during probe
      }
    }

    const totalLatency = Math.max(1, Math.round(nowMs() - start));
    return {
      ok: true,
      latencyMs: totalLatency,
      serverVersion,
      s3Enabled: true,
      writable: true,
      vaultInitialized,
      vaultId,
      errorCode: null,
      humanMessage: vaultInitialized
        ? `S3 对象存储读写连接正常（延迟 ${totalLatency} ms，已识别远端文库）`
        : `S3 对象存储读写连接正常（延迟 ${totalLatency} ms，首次同步将自动初始化文库）`
    };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(nowMs() - start));
    const classified = classifyS3NetworkError(err);
    return {
      ok: false,
      latencyMs,
      serverVersion: null,
      s3Enabled: true,
      writable: null,
      errorCode: classified.code,
      humanMessage: classified.humanMessage
    };
  }
}
