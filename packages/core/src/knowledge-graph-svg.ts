/**
 * Pure zero-DOM, XML-safe vector SVG exporter for Cure Knowledge Graph (`v0.7.0`).
 * Produces collision-culled `>= 12px` CJK node labels with background halo and semantic edge styles.
 */

import { escapeSvgXml } from './desk-svg-export';
import type { KnowledgeGraphNode, KnowledgeGraphProjection } from './knowledge-graph';

interface LabelRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  ownerId: string;
}

function rectsOverlap(a: LabelRect, b: LabelRect): boolean {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
}

function estimateSvgLabelWidth(text: string, fontSize = 12.5): number {
  let units = 0;
  for (const ch of text) {
    units += ch.charCodeAt(0) > 0x2e7f ? 1.02 : 0.58;
  }
  return Math.ceil(units * fontSize);
}

export function renderKnowledgeGraphToSvg(
  graph: KnowledgeGraphProjection,
  opts?: { theme?: 'light' | 'dark'; title?: string; padding?: number }
): { svg: string; width: number; height: number } {
  const isDark = opts?.theme === 'dark';
  const pal = isDark
    ? {
        bg: '#1D1B19',
        ink: '#EFECE6',
        edge: 'rgba(190, 182, 172, 0.28)',
        seal: '#D96554',
        indigo: '#7297CE',
        bamboo: '#6EA875',
        amber: '#D4A857'
      }
    : {
        bg: '#F6F3EC',
        ink: '#221F1B',
        edge: 'rgba(84, 78, 70, 0.24)',
        seal: '#B54434',
        indigo: '#3A5A8C',
        bamboo: '#487A4E',
        amber: '#B28228'
      };

  const pad = Math.max(48, opts?.padding ?? 84);
  const minX = Math.floor(graph.bounds.minX - pad);
  const minY = Math.floor(graph.bounds.minY - pad);
  const width = Math.max(480, Math.ceil(graph.bounds.maxX - graph.bounds.minX + pad * 2));
  const height = Math.max(360, Math.ceil(graph.bounds.maxY - graph.bounds.minY + pad * 2));
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${minX} ${minY} ${width} ${height}" font-family="-apple-system, &quot;Segoe UI&quot;, &quot;Noto Sans SC&quot;, &quot;PingFang SC&quot;, sans-serif">`,
    `<title>${escapeSvgXml(opts?.title || '知识图谱')}</title>`,
    `<rect x="${minX}" y="${minY}" width="${width}" height="${height}" fill="${pal.bg}" />`
  ];

  for (const edge of graph.edges) {
    const a = nodeById.get(edge.source);
    const b = nodeById.get(edge.target);
    if (!a || !b) continue;
    const dash =
      edge.kind === 'transclusion'
        ? ' stroke-dasharray="5 3"'
        : edge.kind === 'tag'
          ? ' stroke-dasharray="2.5 3.5"'
          : '';
    lines.push(
      `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${pal.edge}" stroke-width="1.2"${dash} />`
    );
  }

  const occupied: LabelRect[] = [];
  for (const node of graph.nodes) {
    const fill =
      node.kind === 'source'
        ? pal.indigo
        : node.kind === 'tag'
          ? pal.bamboo
          : node.kind === 'desk'
            ? pal.amber
            : node.onActiveDesk
              ? pal.seal
              : pal.ink;
    lines.push(`<circle cx="${node.x}" cy="${node.y}" r="${node.radius}" fill="${fill}" />`);
    occupied.push({
      x1: node.x - node.radius - 3,
      y1: node.y - node.radius - 3,
      x2: node.x + node.radius + 3,
      y2: node.y + node.radius + 3,
      ownerId: node.id
    });
  }

  const sortedNodes = [...graph.nodes].sort((a, b) => {
    const score = (n: KnowledgeGraphNode): number =>
      (n.onActiveDesk ? 300 : 0) + (n.kind !== 'tag' ? 160 : 0) + n.degree * 12;
    return score(b) - score(a);
  });

  for (const node of sortedNodes) {
    const text = node.label.length > 22 ? `${node.label.slice(0, 22)}…` : node.label;
    const tw = estimateSvgLabelWidth(text, 12.5);
    const halfH = 8.5;
    const rightBox: LabelRect = {
      x1: node.x + node.radius + 6,
      y1: node.y - halfH,
      x2: node.x + node.radius + 10 + tw,
      y2: node.y + halfH,
      ownerId: node.id
    };
    const leftBox: LabelRect = {
      x1: node.x - node.radius - 10 - tw,
      y1: node.y - halfH,
      x2: node.x - node.radius - 6,
      y2: node.y + halfH,
      ownerId: node.id
    };
    const collides = (cand: LabelRect): boolean =>
      occupied.some((b) => b.ownerId !== node.id && rectsOverlap(cand, b));
    let chosen: LabelRect | null = null;
    let drawX = rightBox.x1;
    if (!collides(rightBox)) {
      chosen = rightBox;
      drawX = rightBox.x1;
    } else if (!collides(leftBox)) {
      chosen = leftBox;
      drawX = leftBox.x1 + 4;
    }
    if (!chosen) continue;
    occupied.push(chosen);
    const safeText = escapeSvgXml(text);
    lines.push(
      `<text x="${drawX}" y="${node.y}" dominant-baseline="central" font-size="12.5" font-weight="500" fill="${pal.ink}" stroke="${pal.bg}" stroke-width="3.4" paint-order="stroke fill" stroke-linejoin="round">${safeText}</text>`
    );
  }

  lines.push('</svg>');
  return { svg: lines.join('\n'), width, height };
}
