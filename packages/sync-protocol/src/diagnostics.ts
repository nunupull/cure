/**
 * Human-friendly connection diagnostics (`diagnoseCureSyncServer`, `diagnoseWebDavEndpoint`),
 * plus barrel re-export of portable sync pairing bundle & self-host Docker Compose helpers.
 */

import {
  WebDavVaultManifestSchema,
  buildBasicAuthHeader,
  type WebDavConnectionConfig,
  type WebDavHttpTransport
} from './webdavTypes';
import {
  WEBDAV_PROPFIND_XML_BODY,
  isValidMultistatusXml,
  normalizeWebDavEndpoint
} from './webdavXml';

export * from './pairing';
export * from './s3Diagnostics';

export type SyncDiagnosticErrorCode =
  | 'INVALID_URL'
  | 'UNSUPPORTED_PROTOCOL'
  | 'NETWORK_UNREACHABLE'
  | 'TIMEOUT'
  | 'TLS_ERROR'
  | 'AUTH_FAILED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'NOT_CURE_SERVER'
  | 'WEBDAV_UNSUPPORTED'
  | 'READ_ONLY'
  | 'SERVER_ERROR';

export interface SyncEndpointDiagnostic {
  ok: boolean;
  latencyMs: number;
  serverVersion: string | null;
  s3Enabled: boolean | null;
  allowSignup?: boolean | null;
  maxBlobBytes?: number | null;
  wsPath?: string | null;
  writable: boolean | null;
  vaultInitialized?: boolean;
  vaultId?: string | null;
  errorCode: SyncDiagnosticErrorCode | null;
  humanMessage: string;
}

function formatByteLimitLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  const kib = 1024;
  if (bytes >= gib) {
    const val = bytes / gib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} GB`;
  }
  if (bytes >= mib) {
    const val = bytes / mib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} MB`;
  }
  if (bytes >= kib) {
    return `${Math.round(bytes / kib)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function classifyNetworkError(err: unknown): {
  code: 'TIMEOUT' | 'TLS_ERROR' | 'NETWORK_UNREACHABLE';
  humanMessage: string;
} {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  if (name === 'AbortError' || /timeout|timed?\s*out|ETIMEDOUT/i.test(msg)) {
    return {
      code: 'TIMEOUT',
      humanMessage: '连接超时，请检查服务器地址、端口映射或防火墙设置'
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
    humanMessage: '无法连接到服务器，请确认服务已启动且当前网络可达'
  };
}

export async function diagnoseCureSyncServer(
  rawUrl: string,
  fetchFn: typeof fetch = globalThis.fetch,
  options?: { timeoutMs?: number }
): Promise<SyncEndpointDiagnostic> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'INVALID_URL',
      humanMessage: '请输入同步服务器地址（例如 https://sync.example.com）'
    };
  }

  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'UNSUPPORTED_PROTOCOL',
      humanMessage: '服务器地址必须以 http:// 或 https:// 开头'
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'INVALID_URL',
      humanMessage: '同步服务器地址格式无效，请检查是否包含多余空格或特殊字符'
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'UNSUPPORTED_PROTOCOL',
      humanMessage: '服务器地址必须以 http:// 或 https:// 开头'
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/health$/i, '');
  const baseUrl = `${parsed.origin}${cleanPath}`;
  const start = nowMs();
  const ctrl = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 6000;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const res = await fetchFn(`${baseUrl}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: ctrl.signal
    });
    const latencyMs = Math.max(1, Math.round(nowMs() - start));

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        latencyMs,
        serverVersion: null,
        s3Enabled: null,
        writable: null,
        errorCode: res.status === 401 ? 'AUTH_FAILED' : 'FORBIDDEN',
        humanMessage: `反向代理拦截了健康检查接口（HTTP ${res.status}），请确认已放行 /health 路径`
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        latencyMs,
        serverVersion: null,
        s3Enabled: null,
        writable: null,
        errorCode: 'NOT_CURE_SERVER',
        humanMessage: '未找到同步健康检查接口（HTTP 404），请确认地址指向 Cure 同步服务端'
      };
    }
    if (res.status >= 500) {
      return {
        ok: false,
        latencyMs,
        serverVersion: null,
        s3Enabled: null,
        writable: null,
        errorCode: 'SERVER_ERROR',
        humanMessage: `同步服务端返回内部错误（HTTP ${res.status}），请检查服务端容器日志`
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        latencyMs,
        serverVersion: null,
        s3Enabled: null,
        writable: null,
        errorCode: 'SERVER_ERROR',
        humanMessage: `同步服务端响应异常（HTTP ${res.status}）`
      };
    }

    const body = (await res.json().catch(() => null)) as {
      ok?: unknown;
      service?: unknown;
      version?: unknown;
      s3Enabled?: unknown;
      allowSignup?: unknown;
      maxBlobBytes?: unknown;
      wsPath?: unknown;
    } | null;

    if (!body || body.ok !== true || (body.service !== undefined && body.service !== 'cure-sync-server')) {
      return {
        ok: false,
        latencyMs,
        serverVersion: null,
        s3Enabled: null,
        writable: null,
        errorCode: 'NOT_CURE_SERVER',
        humanMessage: '该地址可访问，但返回的不是 Cure 同步服务端响应'
      };
    }

    const s3Enabled = typeof body.s3Enabled === 'boolean' ? body.s3Enabled : false;
    const rawVersion =
      typeof body.version === 'string' && body.version.trim() ? body.version.trim() : null;
    const serverVersion = rawVersion ?? 'cure-sync-server';
    const allowSignup = typeof body.allowSignup === 'boolean' ? body.allowSignup : null;
    const maxBlobBytes =
      typeof body.maxBlobBytes === 'number' &&
      Number.isFinite(body.maxBlobBytes) &&
      body.maxBlobBytes > 0
        ? Math.floor(body.maxBlobBytes)
        : null;
    const wsPath = typeof body.wsPath === 'string' && body.wsPath.trim() ? body.wsPath.trim() : null;

    const detailParts: string[] = [`延迟 ${latencyMs} ms`];
    if (allowSignup !== null) {
      detailParts.push(allowSignup ? '开放注册' : '已锁定新用户注册');
    }
    if (maxBlobBytes !== null) {
      detailParts.push(`单附件上限 ${formatByteLimitLabel(maxBlobBytes)}`);
    }
    if (s3Enabled) {
      detailParts.push('已启用对象存储附件直传');
    }
    const versionPrefix = rawVersion ? ` v${rawVersion.replace(/^v/i, '')}` : '';

    return {
      ok: true,
      latencyMs,
      serverVersion,
      s3Enabled,
      allowSignup,
      maxBlobBytes,
      wsPath,
      writable: true,
      errorCode: null,
      humanMessage: `同步服务端${versionPrefix}连接正常（${detailParts.join('，')}）`
    };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(nowMs() - start));
    const classified = classifyNetworkError(err);
    return {
      ok: false,
      latencyMs,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: classified.code,
      humanMessage: classified.humanMessage
    };
  } finally {
    clearTimeout(timer);
  }
}

const textDecoder = new TextDecoder();

export async function diagnoseWebDavEndpoint(
  config: WebDavConnectionConfig,
  transport: WebDavHttpTransport
): Promise<SyncEndpointDiagnostic> {
  const rawUrl = config.url.trim();
  if (!rawUrl) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'INVALID_URL',
      humanMessage: '请输入 WebDAV 服务器地址'
    };
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'UNSUPPORTED_PROTOCOL',
      humanMessage: 'WebDAV 地址必须以 http:// 或 https:// 开头'
    };
  }
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return {
        ok: false,
        latencyMs: 0,
        serverVersion: null,
        s3Enabled: null,
        writable: null,
        errorCode: 'UNSUPPORTED_PROTOCOL',
        humanMessage: 'WebDAV 地址必须以 http:// 或 https:// 开头'
      };
    }
  } catch {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'INVALID_URL',
      humanMessage: 'WebDAV 地址格式无效'
    };
  }

  let endpoint: ReturnType<typeof normalizeWebDavEndpoint>;
  try {
    endpoint = normalizeWebDavEndpoint(config.url, config.remotePath);
  } catch (err) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'INVALID_URL',
      humanMessage: err instanceof Error ? err.message : 'WebDAV 路径格式无效'
    };
  }

  if (!config.username.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: 'AUTH_FAILED',
      humanMessage: '请输入 WebDAV 用户名'
    };
  }

  const authHeader = buildBasicAuthHeader(config.username.trim(), config.password);
  const timeoutMs = config.timeoutMs ?? 8000;
  const start = nowMs();

  const send = (
    method: 'GET' | 'PUT' | 'HEAD' | 'MKCOL' | 'PROPFIND',
    url: string,
    headers?: Record<string, string>,
    body?: string
  ) =>
    transport.request({
      method,
      url,
      headers: { Authorization: authHeader, ...(headers ?? {}) },
      body: body ?? null,
      timeoutMs
    });

  try {
    const baseProbeUrl = `${endpoint.baseUrl}/`;
    const probeRes = await send(
      'PROPFIND',
      baseProbeUrl,
      { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      WEBDAV_PROPFIND_XML_BODY
    );
    const latencyMs = Math.max(1, Math.round(nowMs() - start));
    const rawServerHdr = probeRes.headers['server'] ?? probeRes.headers['dav'] ?? null;
    const serverVersion = rawServerHdr ? rawServerHdr.trim().slice(0, 64) : null;

    if (probeRes.status === 401) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: null,
        writable: false,
        errorCode: 'AUTH_FAILED',
        humanMessage:
          'WebDAV 账号或密码错误（HTTP 401）。若使用坚果云或 Nextcloud，请填入“应用专用密码”而非网页登录密码'
      };
    }
    if (probeRes.status === 403) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: null,
        writable: false,
        errorCode: 'FORBIDDEN',
        humanMessage: 'WebDAV 访问被拒绝（HTTP 403），请检查远端目录路径或应用密码读写权限'
      };
    }
    if (probeRes.status === 405 || probeRes.status === 501) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: null,
        writable: false,
        errorCode: 'WEBDAV_UNSUPPORTED',
        humanMessage: '该地址不支持 WebDAV 协议（PROPFIND 被拒绝），请填写网盘提供的 WebDAV 专用地址'
      };
    }
    if (probeRes.status === 200) {
      const xmlText = textDecoder.decode(probeRes.body);
      if (!isValidMultistatusXml(xmlText)) {
        return {
          ok: false,
          latencyMs,
          serverVersion,
          s3Enabled: null,
          writable: false,
          errorCode: 'WEBDAV_UNSUPPORTED',
          humanMessage: '该地址返回的是普通网页而非 WebDAV 接口，请确认填写了正确的 WebDAV 路径（如 /dav/）'
        };
      }
    }
    if (probeRes.status >= 500) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: null,
        writable: false,
        errorCode: 'SERVER_ERROR',
        humanMessage: `WebDAV 服务端返回内部错误（HTTP ${probeRes.status}）`
      };
    }

    const ensureChain = async (targetNoSlash: string): Promise<number> => {
      const clean = targetNoSlash.replace(/\/+$/, '');
      const u = new URL(clean);
      if (!u.pathname || u.pathname === '/') return 200;
      const check = await send(
        'PROPFIND',
        `${clean}/`,
        { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        WEBDAV_PROPFIND_XML_BODY
      );
      if (check.status === 207 || check.status === 200) return 200;
      if (check.status !== 404 && check.status !== 409) return check.status;
      const idx = clean.lastIndexOf('/');
      const parent = clean.slice(0, idx);
      if (parent.length >= endpoint.origin.length) {
        const pStatus = await ensureChain(parent);
        if (pStatus >= 400) return pStatus;
      }
      const mk = await send('MKCOL', `${clean}/`);
      if (mk.status === 201 || mk.status === 200 || mk.status === 204 || mk.status === 405) {
        return 201;
      }
      return mk.status;
    };

    const mkStatus = await ensureChain(endpoint.vaultRootUrl);
    if (mkStatus === 401) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: null,
        writable: false,
        errorCode: 'AUTH_FAILED',
        humanMessage: 'WebDAV 认证失败（HTTP 401），请检查账号与应用专用密码'
      };
    }
    if (mkStatus >= 400) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: null,
        writable: false,
        errorCode: mkStatus === 404 ? 'NOT_FOUND' : 'READ_ONLY',
        humanMessage:
          mkStatus === 404
            ? '无法找到指定的 WebDAV 根目录（HTTP 404），请确认网盘根路径是否正确'
            : `WebDAV 目录无法创建子文件夹（HTTP ${mkStatus}），请检查账号是否具备写入权限`
      };
    }

    const probePayload = JSON.stringify({
      format: 'cure-webdav-probe-v1',
      checkedAt: Date.now()
    });
    const putProbe = await send(
      'PUT',
      `${endpoint.vaultRootUrl}/probe.json`,
      { 'Content-Type': 'application/json; charset=utf-8' },
      probePayload
    );
    if (putProbe.status === 401) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: null,
        writable: false,
        errorCode: 'AUTH_FAILED',
        humanMessage: 'WebDAV 写入认证失败（HTTP 401），请检查应用专用密码'
      };
    }
    if (putProbe.status < 200 || putProbe.status >= 300) {
      return {
        ok: false,
        latencyMs,
        serverVersion,
        s3Enabled: null,
        writable: false,
        errorCode: 'READ_ONLY',
        humanMessage: `WebDAV 目录可读取但无法写入文件（HTTP ${putProbe.status}），请确认账号拥有写入权限且空间充足`
      };
    }

    let vaultInitialized = false;
    let vaultId: string | null = null;
    const manifestRes = await send('GET', `${endpoint.vaultRootUrl}/manifest.json`, {
      Accept: 'application/json'
    });
    if (manifestRes.status >= 200 && manifestRes.status < 300) {
      try {
        const parsed = WebDavVaultManifestSchema.safeParse(
          JSON.parse(textDecoder.decode(manifestRes.body))
        );
        if (parsed.success) {
          vaultInitialized = true;
          vaultId = parsed.data.vaultId;
        }
      } catch {
        // ignore uninitialized or malformed manifest during probe
      }
    }

    const totalLatency = Math.max(1, Math.round(nowMs() - start));
    return {
      ok: true,
      latencyMs: totalLatency,
      serverVersion,
      s3Enabled: null,
      writable: true,
      vaultInitialized,
      vaultId,
      errorCode: null,
      humanMessage: vaultInitialized
        ? `WebDAV 读写连接正常（延迟 ${totalLatency} ms，已识别远端文库）`
        : `WebDAV 读写连接正常（延迟 ${totalLatency} ms，首次同步将自动初始化文库目录）`
    };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(nowMs() - start));
    const classified = classifyNetworkError(err);
    return {
      ok: false,
      latencyMs,
      serverVersion: null,
      s3Enabled: null,
      writable: null,
      errorCode: classified.code,
      humanMessage: classified.humanMessage
    };
  }
}
