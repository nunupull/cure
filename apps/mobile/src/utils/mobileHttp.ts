/**
 * Native-first HTTP & WebDAV transport layer for Cure Mobile:
 * - On Android Native APK: routes HTTP/HTTPS & WebDAV (`PROPFIND`/`MKCOL`/`PUT`/`GET`/`HEAD`)
 *   through `CureNativeHttp` (OkHttp3 native plugin) or `CapacitorHttp`, eliminating WebView
 *   CORS preflight blocks and `https://localhost -> http://192.168.x.x` Mixed-Content blocks.
 * - On Web PWA & Vitest: falls back seamlessly to standard `fetch`.
 */

import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { base64ToBytes, bytesToBase64 } from '@cure/sync-protocol';

export type WebDavMethod = 'GET' | 'PUT' | 'HEAD' | 'MKCOL' | 'PROPFIND' | 'DELETE' | 'OPTIONS';

export interface WebDavHttpRequest {
  method: WebDavMethod;
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  timeoutMs?: number;
}

export interface WebDavHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  bodyText: string;
  bodyBytes: Uint8Array;
}

export interface WebDavHttpTransport {
  request(req: WebDavHttpRequest): Promise<WebDavHttpResponse>;
}

interface CureNativeHttpPlugin {
  request(options: {
    url: string;
    method: string;
    headers?: Record<string, string>;
    bodyBase64?: string;
    followRedirects?: boolean;
    timeoutMs?: number;
  }): Promise<{
    status: number;
    headers: Record<string, string>;
    bodyBase64: string;
    tempFileName?: string;
    tempFilePath?: string;
    bodyByteLength?: number;
  }>;
  deleteTempBodyFile?(options: { tempFileName: string }): Promise<{ ok: boolean }>;
}

export const LARGE_NATIVE_BODY_THRESHOLD_BYTES = 2 * 1024 * 1024;

const CureNativeHttp = registerPlugin<CureNativeHttpPlugin>('CureNativeHttp');
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function isNativeMobileRuntime(): boolean {
  try {
    return typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function normalizeHttpBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function resolveLanEndpointUrl(lanBaseUrl: string, apiPath: string): string {
  if (/^https?:\/\//i.test(apiPath)) return apiPath;
  const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const base = normalizeHttpBaseUrl(lanBaseUrl);
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

function headersToRecord(init?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  new Headers(init).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function bodyInitToBytes(body?: BodyInit | null): Promise<Uint8Array | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return utf8Encoder.encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  return utf8Encoder.encode(String(body));
}

async function executeNativeRawRequest(params: {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyBytes?: Uint8Array;
  followRedirects: boolean;
  timeoutMs?: number;
}): Promise<{ status: number; headers: Record<string, string>; bytes: Uint8Array }> {
  const bodyBase64 = params.bodyBytes ? bytesToBase64(params.bodyBytes) : undefined;

  if (Capacitor.isPluginAvailable('CureNativeHttp')) {
    const res = await CureNativeHttp.request({
      url: params.url,
      method: params.method,
      headers: params.headers,
      bodyBase64,
      followRedirects: params.followRedirects,
      timeoutMs: params.timeoutMs ?? 15000
    });
    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers ?? {})) {
      normalizedHeaders[k.toLowerCase()] = String(v);
    }
    if (res.tempFilePath && typeof Capacitor.convertFileSrc === 'function') {
      try {
        const localAssetUrl = Capacitor.convertFileSrc(res.tempFilePath);
        const fileRes = await fetch(localAssetUrl);
        if (!fileRes.ok) {
          throw new Error(`无法读取本地流式缓存响应 (${fileRes.status})`);
        }
        return {
          status: res.status,
          headers: normalizedHeaders,
          bytes: new Uint8Array(await fileRes.arrayBuffer())
        };
      } finally {
        if (res.tempFileName && typeof CureNativeHttp.deleteTempBodyFile === 'function') {
          void CureNativeHttp.deleteTempBodyFile({ tempFileName: res.tempFileName }).catch(() => {});
        }
      }
    }
    return {
      status: res.status,
      headers: normalizedHeaders,
      bytes: res.bodyBase64 ? base64ToBytes(res.bodyBase64) : new Uint8Array(0)
    };
  }

  // Fallback to built-in CapacitorHttp for standard HTTP verbs
  const isTextJson =
    params.bodyBytes &&
    (params.headers['Content-Type'] ?? params.headers['content-type'] ?? '').includes('json');
  const dataPayload = params.bodyBytes
    ? isTextJson
      ? utf8Decoder.decode(params.bodyBytes)
      : bodyBase64
    : undefined;

  const capRes = await CapacitorHttp.request({
    url: params.url,
    method: params.method,
    headers: params.headers,
    ...(dataPayload !== undefined ? { data: dataPayload } : {}),
    responseType: 'arraybuffer',
    disableRedirects: !params.followRedirects,
    connectTimeout: params.timeoutMs ?? 15000,
    readTimeout: params.timeoutMs ?? 20000
  });
  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(capRes.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = String(v);
  }
  let bytes = new Uint8Array(0);
  if (typeof capRes.data === 'string' && capRes.data.length > 0) {
    try {
      bytes = base64ToBytes(capRes.data);
    } catch {
      bytes = utf8Encoder.encode(capRes.data);
    }
  } else if (capRes.data instanceof ArrayBuffer) {
    bytes = new Uint8Array(capRes.data);
  } else if (capRes.data && typeof capRes.data === 'object') {
    bytes = utf8Encoder.encode(JSON.stringify(capRes.data));
  }
  return { status: capRes.status, headers: normalizedHeaders, bytes };
}

/**
 * Drop-in `fetch` replacement that transparently uses native Android HTTP for
 * remote `http://` and `https://` URLs when running inside the Capacitor APK.
 */
export const mobileFetch: typeof fetch = (async (
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> => {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  const isRemoteHttp =
    /^https?:\/\//i.test(url) &&
    !/^https?:\/\/localhost(?::\d+)?(?:\/|$)/i.test(url);

  if (isNativeMobileRuntime() && isRemoteHttp) {
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = headersToRecord(init?.headers);
    const bodyBytes = await bodyInitToBytes(init?.body);
    const followRedirects = init?.redirect !== 'manual';
    const raw = await executeNativeRawRequest({
      url,
      method,
      headers,
      bodyBytes,
      followRedirects
    });
    const isNullBodyStatus =
      method === 'HEAD' || raw.status === 204 || raw.status === 304;
    return new Response(isNullBodyStatus ? null : (raw.bytes as BodyInit), {
      status: raw.status,
      headers: raw.headers
    });
  }

  return fetch(input, init);
}) as typeof fetch;

export function createMobileWebDavTransport(customFetch?: typeof fetch): WebDavHttpTransport {
  const fetchFn = customFetch ?? fetch;
  return {
    async request(req: WebDavHttpRequest): Promise<WebDavHttpResponse> {
      const method = req.method.toUpperCase() as WebDavMethod;
      const headers = { ...(req.headers ?? {}) };
      const bodyBytes =
        typeof req.body === 'string'
          ? utf8Encoder.encode(req.body)
          : req.body instanceof Uint8Array
            ? req.body
            : undefined;

      if (!customFetch && isNativeMobileRuntime() && /^https?:\/\//i.test(req.url)) {
        const raw = await executeNativeRawRequest({
          url: req.url,
          method,
          headers,
          bodyBytes,
          followRedirects: true,
          timeoutMs: req.timeoutMs ?? 15000
        });
        return {
          status: raw.status,
          headers: raw.headers,
          body: raw.bytes,
          bodyText: utf8Decoder.decode(raw.bytes),
          bodyBytes: raw.bytes
        };
      }

      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer =
        ctrl && req.timeoutMs
          ? setTimeout(() => ctrl.abort(), req.timeoutMs)
          : null;
      try {
        const res = await fetchFn(req.url, {
          method,
          headers,
          ...(bodyBytes ? { body: bodyBytes as BodyInit } : {}),
          ...(ctrl ? { signal: ctrl.signal } : {})
        });
        const outHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          outHeaders[k.toLowerCase()] = v;
        });
        const buf = method === 'HEAD' ? new Uint8Array(0) : new Uint8Array(await res.arrayBuffer());
        return {
          status: res.status,
          headers: outHeaders,
          body: buf,
          bodyText: utf8Decoder.decode(buf),
          bodyBytes: buf
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  };
}

export const mobileWebDavTransport = createMobileWebDavTransport();

export interface WebDavDiagnosticResult {
  ok: boolean;
  latencyMs: number;
  writable: boolean;
  directoryExists: boolean;
  humanMessage: string;
}

export function buildBasicAuthHeader(username: string, password: string): string {
  return `Basic ${bytesToBase64(utf8Encoder.encode(`${username}:${password}`))}`;
}

export function buildWebDavTargetUrl(serverUrl: string, remotePath: string): string {
  const base = normalizeHttpBaseUrl(serverUrl);
  const cleanRel = remotePath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return cleanRel ? `${base}/${cleanRel}/` : `${base}/`;
}

export async function diagnoseMobileWebDavEndpoint(
  config: {
    serverUrl: string;
    username: string;
    password: string;
    remotePath: string;
  },
  transport: WebDavHttpTransport = mobileWebDavTransport
): Promise<WebDavDiagnosticResult> {
  const base = normalizeHttpBaseUrl(config.serverUrl);
  if (!/^https?:\/\//i.test(base)) {
    return {
      ok: false,
      latencyMs: 0,
      writable: false,
      directoryExists: false,
      humanMessage: 'WebDAV 地址需以 http:// 或 https:// 开头'
    };
  }
  if (!config.username.trim() || !config.password) {
    return {
      ok: false,
      latencyMs: 0,
      writable: false,
      directoryExists: false,
      humanMessage: '请填写 WebDAV 用户名与应用密码'
    };
  }

  const start = Date.now();
  const targetUrl = buildWebDavTargetUrl(base, config.remotePath);
  const auth = buildBasicAuthHeader(config.username.trim(), config.password);

  try {
    const res = await transport.request({
      method: 'PROPFIND',
      url: targetUrl,
      headers: {
        Authorization: auth,
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8'
      },
      timeoutMs: 10000
    });
    const latencyMs = Math.max(1, Date.now() - start);

    if (res.status === 200 || res.status === 207) {
      return {
        ok: true,
        latencyMs,
        writable: true,
        directoryExists: true,
        humanMessage: `已连通 · ${latencyMs}ms（远端目录就绪）`
      };
    }
    if (res.status === 404) {
      // Verify root endpoint accepts credentials so we distinguish missing subfolder from wrong URL
      const rootRes = await transport.request({
        method: 'PROPFIND',
        url: `${base}/`,
        headers: { Authorization: auth, Depth: '0' },
        timeoutMs: 10000
      });
      if (rootRes.status === 200 || rootRes.status === 207) {
        return {
          ok: true,
          latencyMs: Math.max(1, Date.now() - start),
          writable: true,
          directoryExists: false,
          humanMessage: `账号验证通过 · ${latencyMs}ms（首次同步将自动创建目录）`
        };
      }
      return {
        ok: false,
        latencyMs,
        writable: false,
        directoryExists: false,
        humanMessage: 'WebDAV 根路径不存在（HTTP 404），请核对服务地址'
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        latencyMs,
        writable: false,
        directoryExists: false,
        humanMessage: '认证未通过（HTTP 401/403），请检查账号或独立应用密码'
      };
    }
    return {
      ok: false,
      latencyMs,
      writable: false,
      directoryExists: false,
      humanMessage: `服务器返回 HTTP ${res.status}`
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - start);
    const rawMsg = err instanceof Error ? err.message : '';
    const isCors = !isNativeMobileRuntime() && /failed to fetch|networkerror/i.test(rawMsg);
    return {
      ok: false,
      latencyMs,
      writable: false,
      directoryExists: false,
      humanMessage: isCors
        ? '浏览器网页端受跨域限制，请在 Cure 安卓客户端中使用直连'
        : '无法连接到 WebDAV 服务器，请检查地址与网络'
    };
  }
}
