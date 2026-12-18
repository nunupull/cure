/**
 * SSRF-hardened offline web article clipper (RFC-001 §4.4):
 * - Allows only http: and https: URLs without embedded credentials
 * - Resolves ALL DNS A/AAAA records and verifies every IP is global unicast (`isPublicIpAddress`)
 * - Pins the TCP connection to the verified IP (DNS Pinning) while keeping TLS SNI `servername`
 * - Disables automatic redirects and re-validates every redirect hop (max 5)
 * - Disables gzip/br bomb expansion by requesting `identity` and enforcing a strict 5 MiB byte cap
 * - Extracts clean article content via `linkedom` (ISC) + `@mozilla/readability` (Apache-2.0) + `turndown` (MIT)
 */

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { isPublicIpAddress } from '@cure/core';

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB
const REQUEST_TIMEOUT_MS = 12_000;

export interface ClippedArticle {
  url: string;
  title: string;
  author: string;
  siteName: string;
  excerpt: string;
  contentHtml: string;
  contentMd: string;
}

function validateClipUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('请输入有效的网页 URL（以 http:// 或 https:// 开头）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`出于安全策略，不支持抓取协议 ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('出于安全策略，不允许 URL 包含内嵌凭据');
  }
  if (!parsed.hostname) {
    throw new Error('URL 缺少主机名');
  }
  const lowerHost = parsed.hostname.toLowerCase();
  if (lowerHost === 'localhost' || lowerHost.endsWith('.localhost') || lowerHost.endsWith('.local')) {
    throw new Error('出于安全策略，禁止抓取本机或局域网域名');
  }
  return parsed;
}

async function resolveAndPinHost(hostname: string): Promise<{ address: string; family: 4 | 6 }> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare) || bare.includes(':')) {
    if (!isPublicIpAddress(bare)) {
      throw new Error('出于安全策略，禁止抓取私有、回环或保留 IP 地址');
    }
    return { address: bare, family: bare.includes(':') ? 6 : 4 };
  }
  const records = await dns.lookup(bare, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new Error(`无法解析域名：${bare}`);
  }
  for (const rec of records) {
    if (!isPublicIpAddress(rec.address)) {
      throw new Error(`域名 ${bare} 解析到了非公网地址（${rec.address}），已拦截`);
    }
  }
  const first = records[0]!;
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

function fetchSingleHop(url: URL, pinned: { address: string; family: 4 | 6 }): Promise<{
  status: number;
  location?: string;
  contentType: string;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const pinnedLookup: LookupFunction = (_host, options, callback) => {
      if (typeof options === 'object' && options && options.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        lookup: pinnedLookup,
        ...(isHttps ? { servername: url.hostname.replace(/^\[|\]$/g, '') } : {}),
        headers: {
          'User-Agent': 'Cure/0.1 (Offline Reader; +https://localhost)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.8',
          // Disable automatic compression to prevent decompression bombs
          'Accept-Encoding': 'identity'
        },
        timeout: REQUEST_TIMEOUT_MS
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        const contentType = String(res.headers['content-type'] ?? '');
        if (status >= 300 && status < 400 && location) {
          res.resume();
          resolve({ status, location, contentType, body: '' });
          return;
        }
        const contentEncoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
        if (contentEncoding && contentEncoding !== 'identity') {
          res.destroy();
          reject(new Error(`服务端返回了未请求的压缩编码 (${contentEncoding})，已拒绝`));
          return;
        }
        if (
          contentType &&
          !contentType.toLowerCase().includes('text/html') &&
          !contentType.toLowerCase().includes('application/xhtml') &&
          !contentType.toLowerCase().includes('text/plain')
        ) {
          res.destroy();
          reject(new Error(`目标不是可剪藏的 HTML 页面（${contentType}）`));
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_BODY_BYTES) {
            res.destroy();
            reject(new Error('页面体积超过 5 MiB 上限，已中止抓取'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ status, contentType, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', reject);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('抓取超时（12 秒），请检查网络或改用离线粘贴'));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*'
  });
  td.remove(['script', 'style', 'noscript', 'iframe', 'object', 'embed']);
  return td;
}

export function extractArticleFromHtml(html: string, sourceUrl = 'https://offline.local/'): ClippedArticle {
  const { document } = parseHTML(html);
  // Set documentURI / base so Readability resolves relative links cleanly when possible
  try {
    const base = document.createElement('base');
    base.setAttribute('href', sourceUrl);
    document.head?.appendChild(base);
  } catch {
    // ignore
  }
  const reader = new Readability(document as unknown as Document, { charThreshold: 60 });
  const parsed = reader.parse();
  const td = makeTurndown();

  if (parsed && parsed.content) {
    const contentHtml = parsed.content;
    const contentMd = td.turndown(contentHtml).trim();
    return {
      url: sourceUrl,
      title: (parsed.title || document.title || '未命名网页').trim().slice(0, 180),
      author: (parsed.byline || '').trim().slice(0, 120),
      siteName: (parsed.siteName || '').trim().slice(0, 120),
      excerpt: (parsed.excerpt || contentMd.slice(0, 180)).replace(/\s+/g, ' ').trim().slice(0, 240),
      contentHtml,
      contentMd
    };
  }

  const bodyHtml = document.body?.innerHTML ?? html;
  const contentMd = td.turndown(bodyHtml).trim();
  const fallbackTitle = (document.title || contentMd.split('\n')[0] || '未命名网页')
    .replace(/^#+\s*/, '')
    .trim()
    .slice(0, 180);
  return {
    url: sourceUrl,
    title: fallbackTitle || '未命名网页',
    author: '',
    siteName: '',
    excerpt: contentMd.replace(/\s+/g, ' ').trim().slice(0, 240),
    contentHtml: bodyHtml,
    contentMd
  };
}

export async function clipWebPageSafely(rawUrl: string): Promise<ClippedArticle> {
  let current = validateClipUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const pinned = await resolveAndPinHost(current.hostname);
    const res = await fetchSingleHop(current, pinned);
    if (res.status >= 300 && res.status < 400 && res.location) {
      if (hop === MAX_REDIRECTS) {
        throw new Error('重定向次数过多（超过 5 次），已中止抓取');
      }
      current = validateClipUrl(new URL(res.location, current).toString());
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`目标页面返回 HTTP ${res.status}`);
    }
    if (res.contentType.toLowerCase().includes('text/plain')) {
      const md = res.body.trim();
      const firstLine = (md.split(/\r?\n/).find((l) => l.trim()) ?? current.hostname).slice(0, 160);
      return {
        url: current.toString(),
        title: firstLine,
        author: '',
        siteName: current.hostname,
        excerpt: md.replace(/\s+/g, ' ').slice(0, 240),
        contentHtml: `<pre>${md.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!))}</pre>`,
        contentMd: md
      };
    }
    return extractArticleFromHtml(res.body, current.toString());
  }
  throw new Error('未能完成网页剪藏');
}
