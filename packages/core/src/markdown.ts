/**
 * Markdown manuscript assembly & Open JSON Canvas 1.0 (jsoncanvas.org) + Cure export helpers.
 */

import { z } from 'zod';
import { generateNKeysBetween } from './fractional';
import type { SeedData } from './demo-seed';
import type { ManuscriptProjection } from './flow';
import {
  AnchorSideSchema,
  CURE_CONSTANTS,
  FlowModeSchema,
  FlowRoleSchema,
  LeafActorSchema,
  LeafKindSchema,
  LeafStatusSchema,
  LeafTintSchema,
  ThreadKindSchema,
  ThreadRouteStyleSchema,
  type Desk,
  type Folio,
  type Leaf,
  type LeafTint,
  type Placement,
  type Thread
} from './types';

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

  parts.push(`# ${projection.desk.title || '未命名笔记'}\n`);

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
            const label = a.relationLabel ? `**旁注 · ${a.relationLabel}**\n` : '**旁注**\n';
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
      cure: {
        tint: f.tint,
        isCollapsed: f.isCollapsed,
        orderKey: f.orderKey,
        zIndex: f.zIndex,
        parentFolioId: f.parentFolioId
      }
    });
  }

  for (const p of params.placements) {
    if (p.deskId !== desk.id || p.deletedAtHlc !== null) continue;
    const leaf = leavesById.get(p.leafId);
    if (!leaf) continue;
    const usesTitleFallback = !leaf.contentMd && Boolean(leaf.title) && leaf.kind !== 'note';
    nodes.push({
      id: p.id,
      type: 'text',
      text: usesTitleFallback ? leaf.title : leaf.contentMd,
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
        headingShift: p.headingShift,
        isFolded: p.isFolded,
        isAutoHeight: p.isAutoHeight,
        zIndex: p.zIndex,
        title: leaf.title,
        kind: leaf.kind,
        status: leaf.status,
        tags: leaf.tags,
        createdBy: leaf.createdBy,
        ...(leaf.kind === 'widget' && leaf.widgetCode ? { widgetCode: leaf.widgetCode } : {}),
        ...(Object.keys(leaf.widgetData).length > 0 ? { widgetData: leaf.widgetData } : {}),
        ...(usesTitleFallback ? { rawContentMd: leaf.contentMd } : {})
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

const CANVAS_COLOR_TO_TINT: Record<string, LeafTint> = {
  '1': 'camellia',
  '2': 'walnut',
  '3': 'ginkgo',
  '4': 'bamboo',
  '5': 'celadon',
  '6': 'wisteria'
};

function makeImportId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function resolveImportedTint(canvasColor: string | undefined, cureTint: unknown): LeafTint {
  const parsed = LeafTintSchema.safeParse(cureTint);
  if (parsed.success) return parsed.data;
  if (canvasColor && CANVAS_COLOR_TO_TINT[canvasColor]) {
    return CANVAS_COLOR_TO_TINT[canvasColor]!;
  }
  return 'default';
}

function buildImportedLeaf(
  id: string,
  md: string,
  now: number,
  cure: Record<string, unknown> = {}
): Leaf {
  const rawMd = typeof cure.rawContentMd === 'string' ? cure.rawContentMd : md;
  const trimmed = rawMd.trim();
  const explicitTitle = typeof cure.title === 'string' ? cure.title.trim() : '';
  const kindParsed = LeafKindSchema.safeParse(cure.kind);
  const statusParsed = LeafStatusSchema.safeParse(cure.status);
  const actorParsed = LeafActorSchema.safeParse(cure.createdBy);
  const tags = Array.isArray(cure.tags)
    ? cure.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  const widgetData =
    cure.widgetData && typeof cure.widgetData === 'object' && !Array.isArray(cure.widgetData)
      ? (cure.widgetData as Record<string, unknown>)
      : {};
  return {
    id,
    title: trimmed ? extractTitleFromMarkdown(trimmed, explicitTitle || '未命名卡片') : explicitTitle || '未命名卡片',
    plainText: trimmed ? markdownToPlainText(trimmed) : explicitTitle,
    contentMd: trimmed,
    tags,
    status: statusParsed.success ? statusParsed.data : 'note',
    sourceId: null,
    sourcePage: null,
    sourceAnnotationId: null,
    daybookDate: null,
    createdBy: actorParsed.success ? actorParsed.data : 'user',
    kind: kindParsed.success ? kindParsed.data : 'note',
    widgetCode: typeof cure.widgetCode === 'string' ? cure.widgetCode : '',
    widgetData,
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  };
}

const JsonCanvasNodeSchema = z
  .object({
    id: z.string().min(1),
    type: z.enum(['text', 'file', 'link', 'group']),
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite(),
    height: z.number().finite(),
    color: z.string().optional(),
    text: z.string().optional(),
    file: z.string().optional(),
    subpath: z.string().optional(),
    url: z.string().optional(),
    label: z.string().optional(),
    cure: z.record(z.string(), z.unknown()).optional()
  })
  .passthrough();

const JsonCanvasEdgeSchema = z
  .object({
    id: z.string().min(1),
    fromNode: z.string().min(1),
    toNode: z.string().min(1),
    fromSide: AnchorSideSchema.optional(),
    toSide: AnchorSideSchema.optional(),
    fromEnd: z.enum(['none', 'arrow']).optional(),
    toEnd: z.enum(['none', 'arrow']).optional(),
    color: z.string().optional(),
    label: z.string().optional(),
    cure: z.record(z.string(), z.unknown()).optional()
  })
  .passthrough();

const JsonCanvasSchema = z
  .object({
    nodes: z.array(JsonCanvasNodeSchema).default([]),
    edges: z.array(JsonCanvasEdgeSchema).default([]),
    desk: z
      .object({
        title: z.string().optional(),
        flowMode: FlowModeSchema.optional()
      })
      .optional()
  })
  .passthrough();

/**
 * Import an Open JSON Canvas 1.0 document (including third-party `.canvas` and Cure's own extended export)
 * into a brand-new Desk bundle with freshly generated UUIDs so repeated imports never collide.
 */
export function importJsonCanvasToDesk(
  raw: unknown,
  fallbackTitle = '导入的白板',
  now = Date.now()
): SeedData {
  const input = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  const parsed = JsonCanvasSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error('无效的 JSON Canvas 文件格式');
  }
  const data = parsed.data;
  const deskId = makeImportId('desk');
  const title = data.desk?.title?.trim() || fallbackTitle.trim() || '导入的白板';
  const flowMode = data.desk?.flowMode ?? 'spatial';

  const idMap = new Map<string, { type: 'folio' | 'placement'; id: string }>();
  const groupNodes = data.nodes.filter((n) => n.type === 'group');
  const itemNodes = data.nodes.filter((n) => n.type !== 'group');

  const folioOrderKeys = generateNKeysBetween(null, null, groupNodes.length);
  const folios: Folio[] = groupNodes.map((n, idx) => {
    const id = makeImportId('folio');
    idMap.set(n.id, { type: 'folio', id });
    const cure = n.cure ?? {};
    const orderKey =
      typeof cure.orderKey === 'string' && cure.orderKey.trim().length > 0
        ? cure.orderKey
        : folioOrderKeys[idx]!;
    return {
      id,
      deskId,
      parentFolioId: null,
      title: n.label?.trim() || `分组 ${idx + 1}`,
      tint: resolveImportedTint(n.color, cure.tint),
      x: n.x,
      y: n.y,
      width: Math.max(120, n.width),
      height: Math.max(60, n.height),
      isCollapsed: cure.isCollapsed === true,
      orderKey,
      zIndex: typeof cure.zIndex === 'number' && Number.isFinite(cure.zIndex) ? cure.zIndex : idx + 1,
      deletedAtHlc: null
    };
  });

  groupNodes.forEach((n, idx) => {
    const rawParent = n.cure?.parentFolioId;
    if (typeof rawParent === 'string') {
      const mappedParent = idMap.get(rawParent);
      if (mappedParent?.type === 'folio' && mappedParent.id !== folios[idx]!.id) {
        folios[idx]!.parentFolioId = mappedParent.id;
      }
    }
  });

  // Sort folios by ascending area for geometric fallback containment of third-party `.canvas` files
  const foliosByArea = [...folios].sort((a, b) => a.width * a.height - b.width * b.height);

  const placementOrderKeys = generateNKeysBetween(null, null, itemNodes.length);
  const leaves: Leaf[] = [];
  const placements: Placement[] = [];

  itemNodes.forEach((n, idx) => {
    const leafId = makeImportId('leaf');
    const placementId = makeImportId('place');
    idMap.set(n.id, { type: 'placement', id: placementId });
    const cure = n.cure ?? {};

    let md = '';
    if (n.type === 'text') {
      md = n.text ?? '';
    } else if (n.type === 'link') {
      const url = (n.url ?? '').trim();
      const label = n.label?.trim() || url || '外部链接';
      md = url ? `## ${label}\n\n[${url}](${url})` : `## ${label}`;
    } else {
      const fileRef = (n.file ?? '').trim();
      const subpath = (n.subpath ?? '').trim();
      const ref = `${fileRef}${subpath}` || '外部文件';
      md = `## ${fileRef || '外部文件'}\n\n> 导入自 JSON Canvas 文件引用：\`${ref}\``;
    }

    leaves.push(buildImportedLeaf(leafId, md, now, cure));

    let folioId: string | null = null;
    if (typeof cure.folioId === 'string') {
      const mapped = idMap.get(cure.folioId);
      if (mapped?.type === 'folio') folioId = mapped.id;
    } else if (cure.folioId !== null) {
      const cx = n.x + Math.max(180, n.width) / 2;
      const cy = n.y + Math.max(60, n.height) / 2;
      const enclosing = foliosByArea.find(
        (f) => cx >= f.x && cx <= f.x + f.width && cy >= f.y && cy <= f.y + f.height
      );
      if (enclosing) folioId = enclosing.id;
    }

    const flowRoleParsed = FlowRoleSchema.safeParse(cure.flowRole);
    const orderKey =
      typeof cure.orderKey === 'string' && cure.orderKey.trim().length > 0
        ? cure.orderKey
        : placementOrderKeys[idx]!;
    const width = Math.max(CURE_CONSTANTS.LEAF_MIN_WIDTH, n.width);
    const explicitAutoHeight = typeof cure.isAutoHeight === 'boolean' ? cure.isAutoHeight : null;
    const height =
      explicitAutoHeight === true
        ? -1
        : n.height > 0
          ? Math.max(CURE_CONSTANTS.LEAF_MIN_HEIGHT, n.height)
          : -1;
    const rawHeadingShift =
      typeof cure.headingShift === 'number' && Number.isFinite(cure.headingShift)
        ? Math.max(-3, Math.min(3, Math.trunc(cure.headingShift)))
        : 0;

    placements.push({
      id: placementId,
      deskId,
      leafId,
      folioId,
      x: n.x,
      y: n.y,
      width,
      height,
      isAutoHeight: explicitAutoHeight ?? height < 0,
      isFolded: cure.isFolded === true,
      tint: resolveImportedTint(n.color, cure.tint),
      flowRole: flowRoleParsed.success ? flowRoleParsed.data : 'body',
      orderKey,
      bridgeNote: typeof cure.bridgeNote === 'string' ? cure.bridgeNote : '',
      headingShift: rawHeadingShift,
      zIndex: typeof cure.zIndex === 'number' && Number.isFinite(cure.zIndex) ? cure.zIndex : 10 + idx,
      deletedAtHlc: null
    });
  });

  const threads: Thread[] = [];
  for (const e of data.edges) {
    const from = idMap.get(e.fromNode);
    const to = idMap.get(e.toNode);
    if (!from || !to || (from.type === to.type && from.id === to.id)) continue;
    const cure = e.cure ?? {};
    const kindParsed = ThreadKindSchema.safeParse(cure.kind);
    const routeParsed = ThreadRouteStyleSchema.safeParse(cure.routeStyle);
    const kind = kindParsed.success ? kindParsed.data : e.toEnd === 'arrow' ? 'spine' : 'reference';
    threads.push({
      id: makeImportId('thread'),
      deskId,
      kind,
      fromType: from.type,
      fromId: from.id,
      fromSide: e.fromSide ?? 'auto',
      toType: to.type,
      toId: to.id,
      toSide: e.toSide ?? 'auto',
      routeStyle: routeParsed.success ? routeParsed.data : 'curve',
      label: e.label ?? '',
      tint: resolveImportedTint(e.color, cure.tint),
      controlPoints: [],
      deletedAtHlc: null
    });
  }

  let viewport: Desk['viewport'] = { x: 80, y: 60, zoom: CURE_CONSTANTS.DEFAULT_ZOOM };
  const boxes = [...folios, ...placements];
  if (boxes.length > 0) {
    const minX = Math.min(...boxes.map((b) => b.x));
    const minY = Math.min(...boxes.map((b) => b.y));
    const zoom = CURE_CONSTANTS.DEFAULT_ZOOM;
    viewport = { x: Math.round(80 - minX * zoom), y: Math.round(80 - minY * zoom), zoom };
  }

  const desk: Desk = {
    id: deskId,
    title,
    flowMode,
    parentDeskId: null,
    viewport,
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  };

  return { desk, folios, leaves, placements, threads };
}

/**
 * Import a Markdown file into a Desk, stripping optional YAML frontmatter and splitting
 * on ATX `## ` headings (outside fenced code blocks) into atomic Leaves connected by `spine` threads.
 */
export function importMarkdownToDesk(filename: string, md: string, now = Date.now()): SeedData {
  const normalized = md.replace(/\r\n?/g, '\n');
  let body = normalized;
  let frontmatterTitle = '';

  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (fmMatch) {
    const fmBlock = fmMatch[1] ?? '';
    const titleLine = /^title:\s*(.+)$/m.exec(fmBlock);
    if (titleLine?.[1]) {
      frontmatterTitle = titleLine[1].trim().replace(/^["']|["']$/g, '').replaceAll('\\"', '"').trim();
    }
    body = normalized.slice(fmMatch[0].length);
  }

  const lines = body.split('\n');
  let inFence: string | null = null;
  const sections: string[] = [];
  let current: string[] = [];
  let h1Title = '';
  let sawH2 = false;

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (inFence === null) inFence = marker;
      else if (inFence === marker) inFence = null;
      current.push(line);
      continue;
    }
    if (inFence === null) {
      if (!sawH2 && !h1Title && current.every((l) => l.trim() === '')) {
        const h1 = /^#\s+(.+)$/.exec(line);
        if (h1?.[1]) {
          h1Title = h1[1].trim();
          continue;
        }
      }
      if (/^##\s+/.test(line)) {
        const prev = current.join('\n').trim();
        if (prev) sections.push(prev);
        current = [line];
        sawH2 = true;
        continue;
      }
    }
    current.push(line);
  }
  const tail = current.join('\n').trim();
  if (tail) sections.push(tail);
  if (sections.length === 0) sections.push('');

  const stem = filename.replace(/^.*[\\/]/, '').replace(/\.(md|markdown|txt)$/i, '').trim();
  const deskTitle = frontmatterTitle || h1Title || stem || '导入的笔记';
  const deskId = makeImportId('desk');
  const orderKeys = generateNKeysBetween(null, null, sections.length);

  const cols = 3;
  const colStep = 348;
  const rowStep = 280;

  const leaves: Leaf[] = [];
  const placements: Placement[] = [];
  const threads: Thread[] = [];

  sections.forEach((sec, idx) => {
    const leafId = makeImportId('leaf');
    const placementId = makeImportId('place');
    leaves.push(buildImportedLeaf(leafId, sec, now));
    placements.push({
      id: placementId,
      deskId,
      leafId,
      folioId: null,
      x: (idx % cols) * colStep,
      y: Math.floor(idx / cols) * rowStep,
      width: CURE_CONSTANTS.LEAF_DEFAULT_WIDTH,
      height: -1,
      isAutoHeight: true,
      isFolded: false,
      tint: 'default',
      flowRole: 'body',
      orderKey: orderKeys[idx]!,
      bridgeNote: '',
      headingShift: 0,
      zIndex: 10 + idx,
      deletedAtHlc: null
    });
    if (idx > 0) {
      threads.push({
        id: makeImportId('thread'),
        deskId,
        kind: 'spine',
        fromType: 'placement',
        fromId: placements[idx - 1]!.id,
        fromSide: 'auto',
        toType: 'placement',
        toId: placementId,
        toSide: 'auto',
        routeStyle: 'curve',
        label: '',
        tint: 'default',
        controlPoints: [],
        deletedAtHlc: null
      });
    }
  });

  const desk: Desk = {
    id: deskId,
    title: deskTitle,
    flowMode: 'spatial',
    parentDeskId: null,
    viewport: { x: 80, y: 80, zoom: CURE_CONSTANTS.DEFAULT_ZOOM },
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  };

  return { desk, folios: [], leaves, placements, threads };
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
