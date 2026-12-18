/**
 * Markdown manuscript assembly & Open JSON Canvas 1.0 (jsoncanvas.org) + Cure export helpers.
 */

import type { ManuscriptProjection } from './flow';
import type { Desk, Folio, Leaf, Placement, Thread } from './types';

export function extractTitleFromMarkdown(md: string, fallback = '未命名卡片'): string {
  const lines = md.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const heading = line.replace(/^#{1,6}\s+/, '').trim();
    const cleaned = heading
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .trim();
    if (cleaned) return cleaned.slice(0, 120);
  }
  return fallback;
}

export function markdownToPlainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?|\n?```$/g, ' '))
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/[*_~==]/g, '')
    .replace(/\r?\n+/g, '\n')
    .trim();
}

export function shiftMarkdownHeadings(md: string, shift: number): string {
  if (shift <= 0) return md;
  let inFence = false;
  return md
    .split('\n')
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      const m = /^(#{1,6})(\s+.*)$/.exec(line);
      if (!m) return line;
      const level = Math.min(6, m[1]!.length + shift);
      return '#'.repeat(level) + m[2]!;
    })
    .join('\n');
}

export function assembleManuscriptMarkdown(
  projection: ManuscriptProjection,
  options: { includeFrontmatter?: boolean; asideStyle?: 'footnotes' | 'blockquote' | 'omit' } = {}
): string {
  const { includeFrontmatter = true, asideStyle = 'footnotes' } = options;
  const parts: string[] = [];
  const footnotes: Array<{ num: number; text: string }> = [];

  if (includeFrontmatter) {
    parts.push(
      [
        '---',
        `title: "${projection.desk.title.replaceAll('"', '\\"')}"`,
        `cure_desk_id: "${projection.desk.id}"`,
        `flow_mode: "${projection.desk.flowMode}"`,
        `exported_at: "${new Date().toISOString()}"`,
        '---',
        ''
      ].join('\n')
    );
  }

  parts.push(`# ${projection.desk.title || '未命名文卷'}\n`);

  for (const chapter of projection.chapters) {
    const chapterShift = chapter.title ? Math.min(3, Math.max(1, chapter.depth)) : 0;
    if (chapter.title) {
      parts.push(`${'#'.repeat(Math.min(6, chapterShift + 1))} ${chapter.title}\n`);
    }
    for (const item of chapter.items) {
      if (item.placement.bridgeNote.trim()) {
        parts.push(`*${item.placement.bridgeNote.trim()}*\n`);
      }
      const shift = chapterShift + item.placement.headingShift;
      let body = shiftMarkdownHeadings(item.leaf.contentMd.trim(), shift);
      if (item.asides.length > 0) {
        if (asideStyle === 'footnotes') {
          const refs: string[] = [];
          for (const aside of item.asides) {
            const num = footnotes.length + 1;
            const prefix = aside.relationLabel ? `**${aside.relationLabel}**：` : '';
            const text = markdownToPlainText(aside.leaf.contentMd).replace(/\n+/g, ' ');
            footnotes.push({ num, text: `${prefix}${text}` });
            refs.push(`[^${num}]`);
          }
          body = `${body} ${refs.join('')}`.trim();
        } else if (asideStyle === 'blockquote') {
          const asideBlocks = item.asides.map((a) => {
            const label = a.relationLabel ? `**眉批 · ${a.relationLabel}**\n` : '**眉批**\n';
            return (label + a.leaf.contentMd.trim())
              .split('\n')
              .map((l) => `> ${l}`)
              .join('\n');
          });
          body = `${body}\n\n${asideBlocks.join('\n\n')}`;
        }
      }
      if (body) parts.push(`${body}\n`);
    }
  }

  if (asideStyle === 'footnotes' && footnotes.length > 0) {
    parts.push('---\n');
    for (const fn of footnotes) {
      parts.push(`[^${fn.num}]: ${fn.text}`);
    }
    parts.push('');
  }

  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/* ---------- Open JSON Canvas 1.0 (https://jsoncanvas.org/spec/1.0/) ---------- */

const TINT_TO_CANVAS_COLOR: Record<string, string | undefined> = {
  camellia: '1',
  walnut: '2',
  ginkgo: '3',
  bamboo: '4',
  celadon: '5',
  wisteria: '6'
};

export function exportDeskToJsonCanvas(params: {
  desk: Desk;
  folios: readonly Folio[];
  placements: readonly Placement[];
  threads: readonly Thread[];
  leavesById: ReadonlyMap<string, Leaf>;
}): Record<string, unknown> {
  const { desk, leavesById } = params;
  const nodes: Array<Record<string, unknown>> = [];

  for (const f of params.folios) {
    if (f.deskId !== desk.id || f.deletedAtHlc !== null) continue;
    nodes.push({
      id: f.id,
      type: 'group',
      x: Math.round(f.x),
      y: Math.round(f.y),
      width: Math.round(f.width),
      height: Math.round(f.height),
      label: f.title,
      ...(TINT_TO_CANVAS_COLOR[f.tint] ? { color: TINT_TO_CANVAS_COLOR[f.tint] } : {}),
      cure: { tint: f.tint, isCollapsed: f.isCollapsed, orderKey: f.orderKey, zIndex: f.zIndex }
    });
  }

  for (const p of params.placements) {
    if (p.deskId !== desk.id || p.deletedAtHlc !== null) continue;
    const leaf = leavesById.get(p.leafId);
    if (!leaf) continue;
    nodes.push({
      id: p.id,
      type: 'text',
      text: leaf.contentMd,
      x: Math.round(p.x),
      y: Math.round(p.y),
      width: Math.round(p.width),
      height: Math.round(p.height > 0 ? p.height : 180),
      ...(TINT_TO_CANVAS_COLOR[p.tint] ? { color: TINT_TO_CANVAS_COLOR[p.tint] } : {}),
      cure: {
        leafId: p.leafId,
        folioId: p.folioId,
        tint: p.tint,
        flowRole: p.flowRole,
        orderKey: p.orderKey,
        bridgeNote: p.bridgeNote,
        isFolded: p.isFolded,
        zIndex: p.zIndex
      }
    });
  }

  const edges: Array<Record<string, unknown>> = [];
  for (const t of params.threads) {
    if (t.deskId !== desk.id || t.deletedAtHlc !== null) continue;
    edges.push({
      id: t.id,
      fromNode: t.fromId,
      toNode: t.toId,
      ...(t.fromSide !== 'auto' ? { fromSide: t.fromSide } : {}),
      ...(t.toSide !== 'auto' ? { toSide: t.toSide } : {}),
      toEnd: t.kind === 'spine' ? 'arrow' : 'none',
      ...(t.label ? { label: t.label } : {}),
      ...(TINT_TO_CANVAS_COLOR[t.tint] ? { color: TINT_TO_CANVAS_COLOR[t.tint] } : {}),
      cure: { kind: t.kind, routeStyle: t.routeStyle, tint: t.tint }
    });
  }

  return {
    cureVersion: 1,
    desk: { id: desk.id, title: desk.title, flowMode: desk.flowMode },
    nodes,
    edges
  };
}

/**
 * Windows/macOS/Linux-safe NFC filename sanitizer (avoids NFD issues and checks stem before ext).
 */
const WINDOWS_RESERVED_STEM = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]+/g;

export function sanitizeFilename(rawName: string, extension = 'md', maxLength = 100): string {
  const normalized = rawName.normalize('NFC').replace(ILLEGAL_FILENAME_CHARS, ' ').trim();
  const stripped = normalized.replace(/^[.\s]+|[.\s]+$/g, '');
  let stem = stripped || 'untitled';
  if (WINDOWS_RESERVED_STEM.test(stem)) {
    stem = `${stem}_`;
  }
  const cleanExt = extension.replace(/^\.+/, '');
  const budget = Math.max(1, maxLength - (cleanExt ? cleanExt.length + 1 : 0));
  if (stem.length > budget) {
    stem = stem.slice(0, budget).trimEnd();
  }
  return cleanExt ? `${stem}.${cleanExt}` : stem;
}
