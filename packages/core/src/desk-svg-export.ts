/**
 * Pure zero-DOM, XML-safe vector SVG exporter for Cure Whiteboards (`v0.6.0`).
 * Renders Folio section frames, Placements (with mineral tints, aside bars & wrapped prose),
 * curved/elbow/straight Threads (with arrowheads & semantic relation pills), and freehand InkStrokes.
 */

import { getMergedLeafTags } from './graph';
import { collapsedFolioWidth } from './subdesk';
import { estimateThreadLabelWidth, routeThread } from './spatial';
import {
  CURE_CONSTANTS,
  type Desk,
  type Folio,
  type InkStroke,
  type Leaf,
  type LeafTint,
  type Placement,
  type Rect,
  type Thread
} from './types';

const INVALID_XML_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

export function escapeSvgXml(raw: string): string {
  return String(raw ?? '')
    .replace(INVALID_XML_CTRL_RE, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

interface SvgThemePalette {
  canvasBg: string;
  paperBg: string;
  elevatedBg: string;
  inkPrimary: string;
  inkSecondary: string;
  inkMuted: string;
  hairline: string;
  seal: string;
  indigo: string;
  tints: Record<LeafTint, { fill: string; border: string }>;
}

const LIGHT_SVG_PALETTE: SvgThemePalette = {
  canvasBg: '#F6F3EC', paperBg: '#FDFBF7', elevatedBg: '#FFFFFF',
  inkPrimary: '#221F1B', inkSecondary: '#544E46', inkMuted: '#7A7267',
  hairline: '#DED8CC', seal: '#B54434', indigo: '#3A5A8C',
  tints: {
    default: { fill: '#FDFBF7', border: '#E2DDD2' }, ginkgo: { fill: '#FBF5E4', border: '#E3CC8E' },
    camellia: { fill: '#FBF0EE', border: '#E4B8B1' }, bamboo: { fill: '#EFF6EE', border: '#B6D3B2' },
    celadon: { fill: '#EDF5F6', border: '#B0CFD4' }, wisteria: { fill: '#F3F0F9', border: '#C5BAE0' },
    walnut: { fill: '#F5EFE9', border: '#D2BEA9' }
  }
};

const DARK_SVG_PALETTE: SvgThemePalette = {
  canvasBg: '#1D1B19', paperBg: '#262320', elevatedBg: '#2E2A26',
  inkPrimary: '#EFECE6', inkSecondary: '#BDB6AC', inkMuted: '#8E867B',
  hairline: '#3C3732', seal: '#D96554', indigo: '#7297CE',
  tints: {
    default: { fill: '#262320', border: '#3E3934' }, ginkgo: { fill: '#312B1E', border: '#5A4D2E' },
    camellia: { fill: '#332322', border: '#5E3B38' }, bamboo: { fill: '#212D22', border: '#3A553C' },
    celadon: { fill: '#202B2E', border: '#395259' }, wisteria: { fill: '#282433', border: '#494063' },
    walnut: { fill: '#2D2620', border: '#544538' }
  }
};

function resolvedCardHeight(p: Placement): number {
  if (p.isFolded) return CURE_CONSTANTS.LEAF_FOLDED_HEIGHT;
  return p.height > 0 ? Math.max(CURE_CONSTANTS.LEAF_MIN_HEIGHT, p.height) : 168;
}

function resolvedFolioRect(f: Folio): Rect {
  return {
    x: f.x,
    y: f.y,
    width: collapsedFolioWidth(f),
    height: f.isCollapsed
      ? CURE_CONSTANTS.FOLIO_HEADER_HEIGHT + 8
      : Math.max(140, f.height)
  };
}

function wrapCardLines(text: string, cardWidth: number, maxLines: number): string[] {
  const maxCols = Math.max(10, Math.floor((cardWidth - 32) / 7.4));
  const out: string[] = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let cur = '';
    let cols = 0;
    for (const ch of line) {
      const w = (ch.codePointAt(0) ?? 0) >= 0x2e80 ? 1.85 : 1;
      if (cols + w > maxCols && cur) {
        out.push(cur);
        if (out.length >= maxLines) return out;
        cur = ch;
        cols = w;
      } else {
        cur += ch;
        cols += w;
      }
    }
    if (cur) {
      out.push(cur);
      if (out.length >= maxLines) return out;
    }
  }
  return out;
}

export interface DeskVectorSvgResult {
  svg: string;
  width: number;
  height: number;
}

export function exportDeskToVectorSvg(params: {
  desk: Desk;
  folios: Iterable<Folio>;
  placements: Iterable<Placement>;
  threads: Iterable<Thread>;
  inkStrokes?: Iterable<InkStroke>;
  leavesById: ReadonlyMap<string, Leaf>;
  theme?: 'light' | 'dark';
}): DeskVectorSvgResult {
  const pal = params.theme === 'dark' ? DARK_SVG_PALETTE : LIGHT_SVG_PALETTE;
  const folios = [...params.folios]
    .filter((f) => f.deletedAtHlc === null)
    .sort((a, b) => a.zIndex - b.zIndex);
  const folioById = new Map(folios.map((f) => [f.id, f]));
  const collapsedIds = new Set(folios.filter((f) => f.isCollapsed).map((f) => f.id));

  const allPlacements = [...params.placements].filter((p) => p.deletedAtHlc === null);
  const placementById = new Map(allPlacements.map((p) => [p.id, p]));
  const visiblePlacements = allPlacements
    .filter((p) => !p.folioId || !collapsedIds.has(p.folioId))
    .sort((a, b) => a.zIndex - b.zIndex);
  const threads = [...params.threads].filter((t) => t.deletedAtHlc === null);
  const inkStrokes = [...(params.inkStrokes ?? [])].filter((s) => s.deletedAtHlc === null);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expandBounds = (x: number, y: number, w: number, h: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + w > maxX) maxX = x + w;
    if (y + h > maxY) maxY = y + h;
  };

  for (const f of folios) {
    const r = resolvedFolioRect(f);
    expandBounds(r.x, r.y, r.width, r.height);
  }
  for (const p of visiblePlacements) {
    expandBounds(p.x, p.y, p.width, resolvedCardHeight(p));
  }
  for (const t of threads) {
    for (const cp of t.controlPoints) expandBounds(cp.x - 24, cp.y - 24, 48, 48);
  }
  for (const st of inkStrokes) {
    for (const pt of st.points) expandBounds(pt[0] - st.size, pt[1] - st.size, st.size * 2, st.size * 2);
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 720;
    maxY = 440;
  }

  const pad = 56;
  const headerBand = 44;
  const vbX = Math.floor(minX - pad);
  const vbY = Math.floor(minY - pad - headerBand);
  const width = Math.max(480, Math.ceil(maxX - minX + pad * 2));
  const height = Math.max(320, Math.ceil(maxY - minY + pad * 2 + headerBand));

  const childCountByFolio = new Map<string, number>();
  for (const p of allPlacements) {
    if (p.folioId) childCountByFolio.set(p.folioId, (childCountByFolio.get(p.folioId) ?? 0) + 1);
  }

  const resolveThreadEndpoint = (type: 'placement' | 'folio', id: string): Rect | null => {
    if (type === 'placement') {
      const p = placementById.get(id);
      if (!p) return null;
      if (p.folioId && collapsedIds.has(p.folioId)) {
        const f = folioById.get(p.folioId);
        return f ? resolvedFolioRect(f) : null;
      }
      return { x: p.x, y: p.y, width: p.width, height: resolvedCardHeight(p) };
    }
    const f = folioById.get(id);
    return f ? resolvedFolioRect(f) : null;
  };

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${vbX} ${vbY} ${width} ${height}" font-family="-apple-system, 'Segoe UI', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei UI', sans-serif">`,
    `<rect x="${vbX}" y="${vbY}" width="${width}" height="${height}" fill="${pal.canvasBg}"/>`,
    `<text x="${vbX + pad}" y="${vbY + 38}" fill="${pal.inkPrimary}" font-size="16" font-weight="600">${escapeSvgXml(params.desk.title || '未命名白板')}</text>`
  ];

  // 1. Folio section frames
  for (const f of folios) {
    const r = resolvedFolioRect(f);
    const tint = pal.tints[f.tint] ?? pal.tints.default;
    const count = childCountByFolio.get(f.id) ?? 0;
    parts.push(
      `<g>`,
      `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="14" fill="${tint.fill}" fill-opacity="${f.isCollapsed ? '0.96' : '0.52'}" stroke="${tint.border}" stroke-width="1.5"/>`,
      `<text x="${r.x + 16}" y="${r.y + 25}" fill="${pal.inkPrimary}" font-size="14" font-weight="600">${escapeSvgXml(f.title || '未命名分组')} (${count})</text>`,
      `</g>`
    );
  }

  // 2. Semantic & spine threads
  for (const t of threads) {
    const fromR = resolveThreadEndpoint(t.fromType, t.fromId);
    const toR = resolveThreadEndpoint(t.toType, t.toId);
    if (!fromR || !toR) continue;
    if (fromR.x === toR.x && fromR.y === toR.y && fromR.width === toR.width) continue;
    const routed = routeThread(fromR, toR, t.fromSide, t.toSide, t.routeStyle, t.controlPoints);
    const isSpine = t.kind === 'spine';
    const color = isSpine ? pal.seal : pal.indigo;
    parts.push(
      `<g>`,
      `<path d="${routed.d}" fill="none" stroke="${color}" stroke-width="${isSpine ? 2.1 : 1.6}"${isSpine ? '' : ' stroke-dasharray="5 4"'} stroke-linecap="round"/>`,
      `<circle cx="${routed.start.x}" cy="${routed.start.y}" r="3" fill="${pal.paperBg}" stroke="${color}" stroke-width="1.6"/>`
    );
    if (isSpine) {
      parts.push(
        `<path d="M -9.5 -4.2 L -0.5 0 L -9.5 4.2 L -7.2 0 Z" fill="${color}" transform="translate(${routed.end.x}, ${routed.end.y}) rotate(${routed.endAngleDeg})"/>`
      );
    }
    if (t.label.trim()) {
      const pw = estimateThreadLabelWidth(t.label);
      parts.push(
        `<g transform="translate(${routed.labelPoint.x}, ${routed.labelPoint.y})">`,
        `<rect x="${-pw / 2}" y="-11" width="${pw}" height="22" rx="11" fill="${pal.elevatedBg}" stroke="${color}" stroke-width="1"/>`,
        `<text text-anchor="middle" dominant-baseline="central" fill="${pal.inkPrimary}" font-size="12" font-weight="500">${escapeSvgXml(t.label.trim())}</text>`,
        `</g>`
      );
    }
    parts.push(`</g>`);
  }

  // 3. Cards (`Placement`)
  for (const p of visiblePlacements) {
    const leaf = params.leavesById.get(p.leafId);
    if (!leaf) continue;
    const h = resolvedCardHeight(p);
    const tint = pal.tints[p.tint] ?? pal.tints.default;
    const title = leaf.title || '未命名卡片';
    const bodyText =
      leaf.plainText.startsWith(title) ? leaf.plainText.slice(title.length).trim() : leaf.plainText;
    const maxLines = p.isFolded ? 0 : Math.max(1, Math.min(7, Math.floor((h - 54) / 18)));
    const lines = maxLines > 0 ? wrapCardLines(bodyText, p.width, maxLines) : [];
    const tags = getMergedLeafTags(leaf).slice(0, 3);

    parts.push(
      `<g transform="translate(${p.x}, ${p.y})">`,
      `<rect width="${p.width}" height="${h}" rx="12" fill="${tint.fill}" stroke="${tint.border}" stroke-width="1.2"/>`
    );
    if (p.flowRole === 'aside') {
      parts.push(`<rect x="0" y="10" width="3" height="${Math.max(16, h - 20)}" rx="1.5" fill="${pal.seal}"/>`);
    }
    const titleClip = wrapCardLines(title, p.width, 1)[0] ?? title;
    parts.push(
      `<text x="16" y="25" fill="${pal.inkPrimary}" font-size="14" font-weight="600">${escapeSvgXml(titleClip)}</text>`
    );
    lines.forEach((ln, idx) => {
      parts.push(
        `<text x="16" y="${48 + idx * 18}" fill="${pal.inkSecondary}" font-size="12.5">${escapeSvgXml(ln)}</text>`
      );
    });
    if (!p.isFolded && tags.length > 0 && h >= 110) {
      const tagText = tags.map((tg) => `#${tg}`).join('  ');
      parts.push(
        `<text x="16" y="${h - 14}" fill="${pal.inkMuted}" font-size="12">${escapeSvgXml(tagText)}</text>`
      );
    }
    parts.push(`</g>`);
  }

  // 4. Freehand InkStrokes
  for (const st of inkStrokes) {
    if (st.points.length < 2) continue;
    const strokeColor = st.color.startsWith('var(') ? pal.inkPrimary : escapeSvgXml(st.color);
    const d = st.points
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${Math.round(pt[0] * 10) / 10} ${Math.round(pt[1] * 10) / 10}`)
      .join(' ');
    parts.push(
      `<path d="${d}" fill="none" stroke="${strokeColor}" stroke-width="${st.size}" stroke-opacity="${st.opacity}" stroke-linecap="round" stroke-linejoin="round"/>`
    );
  }

  parts.push(`</svg>`);
  return { svg: parts.join('\n'), width, height };
}
