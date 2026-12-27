/**
 * SSRF-safe & credential-safe Node.js `http`/`https` executor for `WebDavHttpTransport`.
 *
 * Security & LAN usability guarantees:
 * - Allows legitimate private LAN NAS addresses (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`,
 *   Tailscale `100.64.0.0/10`) and optional loopback WebDAV daemons (`127.0.0.1` / `localhost`).
 * - Blocks non-HTTP schemes (`file://`, `ftp://`, `data:`, `gopher://`, `ws://`, etc.),
 *   cloud instance metadata IPs (`169.254.0.0/16`, `100.100.100.200`, `fd00:ec2::254`,
 *   `metadata.google.internal`), unspecified `0.0.0.0`/`::`, multicast/broadcast, and
 *   IPv4-mapped IPv6 bypasses (`[::ffff:169.254.169.254]` / `[::ffff:a9fe:a9fe]`).
 * - Re-validates resolved DNS IPs via a custom `dns.lookup` hook to defeat DNS rebinding.
 * - Strips `Authorization` & `Cookie` headers on cross-origin or HTTPS->HTTP downgrade redirects,
 *   re-validating every redirect hop.
 * - Enforces hard deadline timeouts and strict request/response byte limits.
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type {
  WebDavHttpRequest,
  WebDavHttpResponse,
  WebDavHttpTransport,
  WebDavMethod
} from '@cure/sync-protocol';

const ALLOWED_METHODS = new Set<WebDavMethod>(['GET', 'PUT', 'HEAD', 'MKCOL', 'PROPFIND']);

const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.google.internal.',
  'metadata',
  'instance-data'
]);

export type WebDavProxyErrorCode =
  | 'INVALID_URL'
  | 'BLOCKED_PROTOCOL'
  | 'BLOCKED_METHOD'
  | 'BLOCKED_HOST'
  | 'BLOCKED_IP'
  | 'BLOCKED_PORT'
  | 'EMBEDDED_CREDENTIALS'
  | 'REQUEST_TOO_LARGE'
  | 'RESPONSE_TOO_LARGE'
  | 'TIMEOUT'
  | 'TOO_MANY_REDIRECTS'
  | 'NETWORK_ERROR';

export class WebDavProxyError extends Error {
  readonly code: WebDavProxyErrorCode;

  constructor(code: WebDavProxyErrorCode, message: string) {
    super(message);
    this.name = 'WebDavProxyError';
    this.code = code;
  }
}

export interface NodeWebDavProxyOptions {
  timeoutMs?: number;
  maxRequestBodyBytes?: number;
  maxResponseBodyBytes?: number;
  maxXmlResponseBytes?: number;
  maxRedirects?: number;
  allowLoopback?: boolean;
  allowPrivateLan?: boolean;
  blockedLoopbackPorts?: Iterable<number>;
  rejectUnauthorizedTls?: boolean;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function expandIpv6Groups(rawIp: string): number[] | null {
  const zoneIdx = rawIp.indexOf('%');
  const clean = (zoneIdx !== -1 ? rawIp.slice(0, zoneIdx) : rawIp).toLowerCase();
  if (!net.isIPv6(clean)) return null;

  // Convert trailing dotted-quad IPv4 (`::ffff:169.254.169.254`) into two 16-bit hex groups
  let normalized = clean;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const g1 = ((v4[0] << 8) | v4[1]).toString(16);
    const g2 = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${g1}:${g2}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups = full.map((g) => Number.parseInt(g, 16));
  if (groups.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

export function isLoopbackIpAddress(ip: string): boolean {
  const v4 = parseIpv4Octets(ip);
  if (v4) return v4[0] === 127;
  const v6 = expandIpv6Groups(ip);
  if (!v6) return false;
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true;
  if (v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff) {
    return (v6[6]! >> 8) === 127;
  }
  return false;
}

export function isBlockedSsrfIpAddress(
  ip: string,
  options?: { allowLoopback?: boolean; allowPrivateLan?: boolean }
): boolean {
  const allowLoopback = options?.allowLoopback ?? true;
  const allowPrivateLan = options?.allowPrivateLan ?? true;

  const v4 = parseIpv4Octets(ip);
  if (v4) {
    const [a, b, c, d] = v4;
    // 0.0.0.0/8 ("this host" / unspecified) — always blocked
    if (a === 0) return true;
    // 127.0.0.0/8 loopback
    if (a === 127) return !allowLoopback;
    // 169.254.0.0/16 link-local & cloud metadata (AWS/GCP/Azure/OpenStack 169.254.169.254)
    if (a === 169 && b === 254) return true;
    // Alibaba Cloud instance metadata IP 100.100.100.200 (while preserving Tailscale 100.64.0.0/10)
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    // Multicast (224.0.0.0/4) & Reserved/Broadcast (240.0.0.0/4)
    if (a >= 224) return true;
    // Private LAN NAS ranges (10/8, 172.16/12, 192.168/16, Tailscale 100.64/10)
    const isPrivate =
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127);
    if (isPrivate) return !allowPrivateLan;
    return false;
  }

  const v6 = expandIpv6Groups(ip);
  if (!v6) return true;

  // Unspecified `::`
  if (v6.every((g) => g === 0)) return true;
  // Loopback `::1`
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return !allowLoopback;
  // IPv4-mapped `::ffff:w1:w2` or IPv4-compatible `::w1:w2`
  const isV4Mapped = v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
  const isV4Compat = v6.slice(0, 6).every((g) => g === 0) && (v6[6]! !== 0 || v6[7]! > 1);
  if (isV4Mapped || isV4Compat) {
    const mappedV4 = `${v6[6]! >> 8}.${v6[6]! & 0xff}.${v6[7]! >> 8}.${v6[7]! & 0xff}`;
    return isBlockedSsrfIpAddress(mappedV4, options);
  }
  // AWS EC2 IPv6 Instance Metadata `fd00:ec2::254`
  if (
    v6[0] === 0xfd00 &&
    v6[1] === 0x0ec2 &&
    v6.slice(2, 7).every((g) => g === 0) &&
    v6[7] === 0x0254
  ) {
    return true;
  }
  // Link-local `fe80::/10` and multicast `ff00::/8`
  if ((v6[0]! & 0xffc0) === 0xfe80) return true;
  if ((v6[0]! & 0xff00) === 0xff00) return true;
  // Unique Local Addresses `fc00::/7` (IPv6 private LAN)
  if ((v6[0]! & 0xfe00) === 0xfc00) return !allowPrivateLan;

  return false;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function effectivePort(url: URL): number {
  if (url.port) return Number.parseInt(url.port, 10);
  return url.protocol === 'https:' ? 443 : 80;
}

export function validateWebDavTargetUrl(rawUrl: string, options?: NodeWebDavProxyOptions): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new WebDavProxyError('INVALID_URL', 'WebDAV 请求地址不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebDavProxyError('INVALID_URL', 'WebDAV 请求地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebDavProxyError(
      'BLOCKED_PROTOCOL',
      `已拦截非 HTTP/HTTPS 协议请求（${parsed.protocol}）`
    );
  }
  if (parsed.username || parsed.password) {
    throw new WebDavProxyError(
      'EMBEDDED_CREDENTIALS',
      '禁止在 WebDAV URL 中内嵌凭据，请使用 Authorization 请求头'
    );
  }

  const host = stripIpv6Brackets(parsed.hostname).toLowerCase();
  if (!host || BLOCKED_HOSTNAMES.has(host)) {
    throw new WebDavProxyError('BLOCKED_HOST', '已拦截受限制的内部元数据主机地址');
  }

  const port = effectivePort(parsed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new WebDavProxyError('BLOCKED_PORT', 'WebDAV 端口号无效');
  }

  const blockedPorts = options?.blockedLoopbackPorts
    ? new Set(options.blockedLoopbackPorts)
    : null;

  if (net.isIP(host) !== 0) {
    if (
      isBlockedSsrfIpAddress(host, {
        allowLoopback: options?.allowLoopback,
        allowPrivateLan: options?.allowPrivateLan
      })
    ) {
      throw new WebDavProxyError('BLOCKED_IP', `已拦截受保护的网络地址（${host}）`);
    }
    if (blockedPorts && isLoopbackIpAddress(host) && blockedPorts.has(port)) {
      throw new WebDavProxyError('BLOCKED_PORT', '禁止访问应用内部本地桥接端口');
    }
  } else if (host === 'localhost' || host.endsWith('.localhost')) {
    if (options?.allowLoopback === false) {
      throw new WebDavProxyError('BLOCKED_HOST', '当前策略禁止访问本机回环地址');
    }
    if (blockedPorts && blockedPorts.has(port)) {
      throw new WebDavProxyError('BLOCKED_PORT', '禁止访问应用内部本地桥接端口');
    }
  }

  return parsed;
}

function sanitizeOutgoingHeaders(
  headers: Record<string, string> | undefined,
  bodyLength: number,
  stripCredentials: boolean
): Record<string, string> {
  const out: Record<string, string> = {
    'User-Agent': 'Cure-Desktop-WebDAV/0.3'
  };
  if (headers) {
    for (const [rawKey, rawVal] of Object.entries(headers)) {
      const k = rawKey.trim();
      if (!k || /[\r\n\0]/.test(k) || /[\r\n\0]/.test(rawVal)) continue;
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'connection' || lower === 'transfer-encoding') continue;
      if (stripCredentials && (lower === 'authorization' || lower === 'cookie')) continue;
      out[k] = rawVal;
    }
  }
  out['Content-Length'] = String(bodyLength);
  return out;
}

function redactUrlForError(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export async function executeNodeWebDavRequest(
  req: WebDavHttpRequest,
  options?: NodeWebDavProxyOptions
): Promise<WebDavHttpResponse> {
  if (!ALLOWED_METHODS.has(req.method)) {
    throw new WebDavProxyError('BLOCKED_METHOD', `不支持的 WebDAV 请求方法：${String(req.method)}`);
  }

  const maxReqBytes = options?.maxRequestBodyBytes ?? 256 * 1024 * 1024;
  const maxResBytes =
    req.method === 'PROPFIND'
      ? (options?.maxXmlResponseBytes ?? Math.min(16 * 1024 * 1024, options?.maxResponseBodyBytes ?? 256 * 1024 * 1024))
      : (options?.maxResponseBodyBytes ?? 256 * 1024 * 1024);
  const timeoutMs = Math.max(100, Math.min(300_000, req.timeoutMs ?? options?.timeoutMs ?? 30_000));
  const maxRedirects = options?.maxRedirects ?? 3;
  const blockedPorts = options?.blockedLoopbackPorts
    ? new Set(options.blockedLoopbackPorts)
    : null;

  const bodyBuf =
    req.body == null
      ? Buffer.alloc(0)
      : typeof req.body === 'string'
        ? Buffer.from(req.body, 'utf8')
        : Buffer.from(req.body.buffer, req.body.byteOffset, req.body.byteLength);

  if (bodyBuf.byteLength > maxReqBytes) {
    throw new WebDavProxyError(
      'REQUEST_TOO_LARGE',
      `WebDAV 上传请求体超出上限（${bodyBuf.byteLength} > ${maxReqBytes} 字节）`
    );
  }

  const initialUrl = validateWebDavTargetUrl(req.url, options);
  const deadlineAt = Date.now() + timeoutMs;

  let currentUrl = initialUrl;
  let currentMethod: WebDavMethod = req.method;
  let currentBody = bodyBuf;
  let stripCreds = false;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new WebDavProxyError('TIMEOUT', `WebDAV 请求超时（${timeoutMs} ms）`);
    }

    const targetPort = effectivePort(currentUrl);
    const outgoingHeaders = sanitizeOutgoingHeaders(
      req.headers,
      currentBody.byteLength,
      stripCreds
    );

    const hopResult = await new Promise<{
      status: number;
      headers: Record<string, string>;
      body: Uint8Array;
      location: string | null;
    }>((resolve, reject) => {
      let settled = false;
      const fail = (err: WebDavProxyError): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const requestFn = currentUrl.protocol === 'https:' ? https.request : http.request;
      const clientReq = requestFn(
        {
          protocol: currentUrl.protocol,
          hostname: stripIpv6Brackets(currentUrl.hostname),
          port: targetPort,
          path: `${currentUrl.pathname}${currentUrl.search}`,
          method: currentMethod,
          headers: outgoingHeaders,
          rejectUnauthorized: options?.rejectUnauthorizedTls ?? true,
          lookup: (hostname, lookupOpts, cb) => {
            const wantAll = typeof lookupOpts === 'object' && lookupOpts?.all === true;
            dns.lookup(hostname, { all: true, verbatim: true }, (dnsErr, addresses) => {
              if (dnsErr) {
                cb(dnsErr, '', 4);
                return;
              }
              for (const entry of addresses) {
                if (
                  isBlockedSsrfIpAddress(entry.address, {
                    allowLoopback: options?.allowLoopback,
                    allowPrivateLan: options?.allowPrivateLan
                  })
                ) {
                  cb(
                    new WebDavProxyError(
                      'BLOCKED_IP',
                      `DNS 解析结果命中受保护地址（${entry.address}），已阻断连接`
                    ),
                    '',
                    4
                  );
                  return;
                }
                if (blockedPorts && isLoopbackIpAddress(entry.address) && blockedPorts.has(targetPort)) {
                  cb(
                    new WebDavProxyError('BLOCKED_PORT', '禁止通过域名解析访问应用内部本地桥接端口'),
                    '',
                    4
                  );
                  return;
                }
              }
              if (wantAll) {
                (cb as (err: NodeJS.ErrnoException | null, res: dns.LookupAddress[]) => void)(
                  null,
                  addresses
                );
              } else {
                const first = addresses[0];
                if (!first) {
                  cb(new Error('DNS lookup returned no addresses'), '', 4);
                  return;
                }
                cb(null, first.address, first.family);
              }
            });
          }
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
          }

          const declaredLen = headers['content-length']
            ? Number.parseInt(headers['content-length'], 10)
            : NaN;
          if (currentMethod !== 'HEAD' && Number.isFinite(declaredLen) && declaredLen > maxResBytes) {
            res.destroy();
            clientReq.destroy();
            fail(
              new WebDavProxyError(
                'RESPONSE_TOO_LARGE',
                `WebDAV 响应体积超出安全上限（${declaredLen} > ${maxResBytes} 字节）`
              )
            );
            return;
          }

          if (currentMethod === 'HEAD') {
            res.resume();
            settled = true;
            clearTimeout(timer);
            resolve({
              status,
              headers,
              body: new Uint8Array(0),
              location: headers['location'] ?? null
            });
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > maxResBytes) {
              res.destroy();
              clientReq.destroy();
              fail(
                new WebDavProxyError(
                  'RESPONSE_TOO_LARGE',
                  `WebDAV 流式响应超出安全上限（>${maxResBytes} 字节）`
                )
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const merged = Buffer.concat(chunks, total);
            resolve({
              status,
              headers,
              body: new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength),
              location: headers['location'] ?? null
            });
          });
          res.on('error', (err) => {
            fail(
              err instanceof WebDavProxyError
                ? err
                : new WebDavProxyError(
                    'NETWORK_ERROR',
                    `读取 WebDAV 响应失败（${redactUrlForError(currentUrl)}）：${err.message}`
                  )
            );
          });
        }
      );

      const timer = setTimeout(() => {
        clientReq.destroy();
        fail(new WebDavProxyError('TIMEOUT', `WebDAV 请求超时（${timeoutMs} ms）`));
      }, remainingMs);

      clientReq.on('error', (err) => {
        if (err instanceof WebDavProxyError) {
          fail(err);
          return;
        }
        fail(
          new WebDavProxyError(
            'NETWORK_ERROR',
            `连接 WebDAV 服务器失败（${redactUrlForError(currentUrl)}）：${err.message}`
          )
        );
      });

      if (currentBody.byteLength > 0 && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
        clientReq.write(currentBody);
      }
      clientReq.end();
    });

    const isRedirect =
      (hopResult.status === 301 ||
        hopResult.status === 302 ||
        hopResult.status === 303 ||
        hopResult.status === 307 ||
        hopResult.status === 308) &&
      Boolean(hopResult.location);

    if (!isRedirect) {
      return {
        status: hopResult.status,
        headers: hopResult.headers,
        body: hopResult.body
      };
    }

    if (hop === maxRedirects) {
      throw new WebDavProxyError('TOO_MANY_REDIRECTS', 'WebDAV 重定向次数过多，请直接使用最终地址');
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(hopResult.location!, currentUrl);
    } catch {
      throw new WebDavProxyError('INVALID_URL', 'WebDAV 重定向目标地址无效');
    }

    // Re-validate redirect target against SSRF & protocol rules
    validateWebDavTargetUrl(nextUrl.toString(), options);

    // Strip credentials permanently if origin changes or protocol downgrades from https -> http
    if (
      nextUrl.origin !== initialUrl.origin ||
      (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:')
    ) {
      stripCreds = true;
    }

    if (hopResult.status === 303 && currentMethod !== 'HEAD') {
      currentMethod = 'GET';
      currentBody = Buffer.alloc(0);
    }
    currentUrl = nextUrl;
  }

  throw new WebDavProxyError('TOO_MANY_REDIRECTS', 'WebDAV 重定向次数超出限制');
}

export function createNodeWebDavTransport(options?: NodeWebDavProxyOptions): WebDavHttpTransport {
  return {
    request: (req) => executeNodeWebDavRequest(req, options)
  };
}
