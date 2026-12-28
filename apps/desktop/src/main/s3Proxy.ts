/**
 * SSRF-safe & credential-safe Node.js `http`/`https` executor for `S3HttpTransport`
 * (Cloudflare R2, MinIO on LAN NAS, Aliyun OSS, Backblaze B2, and AWS S3).
 *
 * Reuses `webdavProxy.ts` network security boundaries:
 * - Allows private LAN NAS MinIO endpoints (`192.168.x.x`, `10.x.x.x`, Tailscale)
 * - Blocks non-HTTP schemes, cloud instance metadata IPs (`169.254.169.254`, `[::ffff:a9fe:a9fe]`,
 *   `100.100.100.200`), DNS rebinding, and Cure's internal loopback bridge ports
 * - Enforces hard deadline timeouts and strict request/response byte limits
 */

import type {
  S3HttpMethod,
  S3HttpRequest,
  S3HttpResponse,
  S3HttpTransport
} from '@cure/sync-protocol';
import {
  WebDavProxyError,
  executeNodeWebDavRequest,
  type NodeWebDavProxyOptions
} from './webdavProxy';

const ALLOWED_S3_METHODS = new Set<S3HttpMethod>(['GET', 'PUT', 'HEAD']);

export type NodeS3ProxyOptions = NodeWebDavProxyOptions;

export async function executeNodeS3Request(
  req: S3HttpRequest,
  options?: NodeS3ProxyOptions
): Promise<S3HttpResponse> {
  if (!ALLOWED_S3_METHODS.has(req.method)) {
    throw new WebDavProxyError(
      'BLOCKED_METHOD',
      `不支持的 S3 对象存储请求方法：${String(req.method)}`
    );
  }
  return executeNodeWebDavRequest(
    {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: req.body,
      timeoutMs: req.timeoutMs
    },
    options
  );
}

export function createNodeS3Transport(options?: NodeS3ProxyOptions): S3HttpTransport {
  return {
    request: (req) => executeNodeS3Request(req, options)
  };
}
