/**
 * Annotation geometry & sorting helpers (PDF/web highlights) plus RFC-001 §4.4
 * global-unicast IP address validation for SSRF-safe outbound web clipping.
 */

import type { NormalizedRect } from './types';

export type PageRotation = 0 | 90 | 180 | 270;

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function clampNormalizedRect(r: NormalizedRect): NormalizedRect {
  const x1 = clamp01(r.x);
  const y1 = clamp01(r.y);
  const x2 = clamp01(r.x + r.width);
  const y2 = clamp01(r.y + r.height);
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1)
  };
}

/**
 * Convert a viewport-space normalized rect on a clockwise-rotated PDF page
 * back into canonical unrotated (0°) page coordinates for storage.
 */
export function unrotateNormalizedRect(rect: NormalizedRect, rotation: PageRotation): NormalizedRect {
  const r = clampNormalizedRect(rect);
  switch (rotation) {
    case 90:
      return clampNormalizedRect({
        x: r.y,
        y: 1 - r.x - r.width,
        width: r.height,
        height: r.width
      });
    case 180:
      return clampNormalizedRect({
        x: 1 - r.x - r.width,
        y: 1 - r.y - r.height,
        width: r.width,
        height: r.height
      });
    case 270:
      return clampNormalizedRect({
        x: 1 - r.y - r.height,
        y: r.x,
        width: r.height,
        height: r.width
      });
    default:
      return r;
  }
}

/**
 * Project a canonical unrotated (0°) normalized rect into viewport space for
 * rendering on a page currently rotated clockwise by `rotation` degrees.
 */
export function rotateNormalizedRect(rect: NormalizedRect, rotation: PageRotation): NormalizedRect {
  const r = clampNormalizedRect(rect);
  switch (rotation) {
    case 90:
      return clampNormalizedRect({
        x: 1 - r.y - r.height,
        y: r.x,
        width: r.height,
        height: r.width
      });
    case 180:
      return clampNormalizedRect({
        x: 1 - r.x - r.width,
        y: 1 - r.y - r.height,
        width: r.width,
        height: r.height
      });
    case 270:
      return clampNormalizedRect({
        x: r.y,
        y: 1 - r.x - r.width,
        width: r.height,
        height: r.width
      });
    default:
      return r;
  }
}

/**
 * Deterministic lexicographic sort key for annotations across pages & coordinates:
 * `PPPPPP:YYYYY:XXXXX` (6-digit 1-based page, 5-digit quantized y/x in [0..10000]).
 */
export function computeAnnotationSortKey(
  page: number,
  rects: ReadonlyArray<NormalizedRect>,
  fallbackOrder = 0
): string {
  const safePage = Math.max(0, Math.min(999999, Math.floor(page)));
  let topY = fallbackOrder;
  let leftX = 0;
  if (rects.length > 0) {
    topY = Infinity;
    leftX = Infinity;
    for (const r of rects) {
      if (r.y < topY || (Math.abs(r.y - topY) < 0.002 && r.x < leftX)) {
        topY = r.y;
        leftX = r.x;
      }
    }
    topY = Math.round(clamp01(topY) * 10000);
    leftX = Math.round(clamp01(leftX) * 10000);
  }
  return `${String(safePage).padStart(6, '0')}:${String(Math.max(0, Math.min(99999, Math.floor(topY)))).padStart(5, '0')}:${String(Math.max(0, Math.min(99999, Math.floor(leftX)))).padStart(5, '0')}`;
}

/* ---------- RFC-001 §4.4 SSRF Global-Unicast IP Validator ---------- */

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p.startsWith('0')) return null; // Reject octal-ambiguous forms
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPublicIpv4(o: [number, number, number, number]): boolean {
  const [a, b, c] = o;
  if (a === 0) return false; // 0.0.0.0/8 "this network"
  if (a === 10) return false; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast (deprecated)
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast (224/4) & reserved/broadcast (240/4)
  return true;
}

function expandIpv6(raw: string): number[] | null {
  const ip = raw.split('%')[0]!.toLowerCase(); // Strip zone index
  if (!ip.includes(':')) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]!);
  const right = halves.length === 2 ? parseSide(halves[1]!) : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Returns true ONLY for globally routable public unicast IPv4/IPv6 addresses.
 * Rejects loopback, RFC1918, CGNAT, link-local, metadata, ULA, multicast,
 * documentation ranges, and IPv4-mapped IPv6 addresses targeting private ranges.
 */
export function isPublicIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  if (!ip) return false;
  const v4 = parseIpv4(ip);
  if (v4) return isPublicIpv4(v4);

  const g = expandIpv6(ip);
  if (!g) return false;

  // ::/128 (unspecified) and ::1/128 (loopback)
  const first7Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
  if (first7Zero && (g[7] === 0 || g[7] === 1)) return false;

  // ::ffff:0:0/96 IPv4-mapped & 64:ff9b::/96 NAT64 well-known prefix
  const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
  const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (isV4Mapped || isNat64) {
    const embedded: [number, number, number, number] = [
      (g[6]! >> 8) & 0xff,
      g[6]! & 0xff,
      (g[7]! >> 8) & 0xff,
      g[7]! & 0xff
    ];
    return isPublicIpv4(embedded);
  }

  // fc00::/7 Unique Local Address (ULA)
  if ((g[0]! & 0xfe00) === 0xfc00) return false;
  // fe80::/10 Link-local, fec0::/10 deprecated site-local
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return false;
  // ff00::/8 Multicast
  if ((g[0]! & 0xff00) === 0xff00) return false;
  // 2001:db8::/32 Documentation
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  // 100::/64 Discard-Only
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false;
  // 2002::/16 6to4 (block to prevent embedding private v4)
  if (g[0] === 0x2002) return false;

  // Allow global unicast 2000::/3
  return (g[0]! & 0xe000) === 0x2000;
}
