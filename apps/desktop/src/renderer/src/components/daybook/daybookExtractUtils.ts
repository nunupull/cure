import {
  computeSmartPlacementPosition,
  extractTitleFromMarkdown,
  markdownToPlainText,
  type Leaf,
  type Placement
} from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import { ydocHub } from '../../store/ydocHub';
import { getActiveDeskViewportAnchor } from '../desk/subDeskActions';

export interface DaybookExtractableBlock {
  id: string;
  kind: 'section' | 'paragraph';
  label: string;
  preview: string;
  headingLevel: number | null;
  headingText: string | null;
  startLine: number;
  endLine: number;
  rawMarkdown: string;
}

const SINGLE_WIKILINK_ONLY_RE = /^\s*(?:[-*+]\s+)?\[\[[^[\]\n]+\]\]\s*$/;

export function deriveExtractedCardTitle(
  rawText: string,
  existingLeaves: Iterable<Leaf>,
  explicitTitle?: string
): string {
  const cleanedExplicit = (explicitTitle ?? '').replace(/[\[\]#|]/g, '').trim();
  const firstLine =
    cleanedExplicit ||
    String(rawText ?? '')
      .split(/\r?\n/)
      .map((l) =>
        l
          .replace(/^\s*(?:#{1,6}|[-*+]|>\s*|\d+\.)\s+/, '')
          .replace(/[\[\]#|]/g, '')
          .trim()
      )
      .find((l) => l.length > 0) ||
    '日记提炼卡片';

  const baseTitle = firstLine.length > 42 ? `${firstLine.slice(0, 42).trim()}…` : firstLine;
  const takenLower = new Set<string>();
  for (const l of existingLeaves) {
    if (l.deletedAtHlc === null && l.title.trim()) {
      takenLower.add(l.title.trim().toLowerCase());
    }
  }
  if (!takenLower.has(baseTitle.toLowerCase())) return baseTitle;
  let n = 2;
  while (takenLower.has(`${baseTitle} ${n}`.toLowerCase())) n += 1;
  return `${baseTitle} ${n}`;
}

export function buildExtractedCardMarkdown(rawBlockMd: string, cardTitle: string): string {
  const trimmed = String(rawBlockMd ?? '').replace(/\r\n?/g, '\n').trim();
  if (!trimmed) return `## ${cardTitle}\n`;
  if (/^\s*#{1,6}\s+/.test(trimmed)) return trimmed;
  const unbulleted = trimmed.replace(/^\s*[-*+]\s+/, '');
  if (unbulleted === cardTitle) return `## ${cardTitle}\n`;
  return `## ${cardTitle}\n\n${unbulleted}`;
}

export function parseDaybookExtractableBlocks(contentMd: string): DaybookExtractableBlock[] {
  const norm = String(contentMd ?? '').replace(/\r\n?/g, '\n');
  const lines = norm.split('\n');
  const headings: Array<{ lineIdx: number; level: number; text: string }> = [];

  let inFence: string | null = null;
  lines.forEach((line, idx) => {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const ch = fence[1]![0]!;
      if (!inFence) inFence = ch;
      else if (inFence === ch) inFence = null;
      return;
    }
    if (inFence) return;
    const hm = /^\s*(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (hm) {
      headings.push({ lineIdx: idx, level: hm[1]!.length, text: hm[2]!.replace(/\s+#+\s*$/, '').trim() });
    }
  });

  const blocks: DaybookExtractableBlock[] = [];

  // Skip line-0 top title heading if it matches the daybook date heading (`# 2026-12-28` or `## 2026-12-28`)
  const sectionHeadings = headings.filter(
    (h, idx) => !(idx === 0 && h.lineIdx === 0 && /^\d{4}-\d{2}-\d{2}\b/.test(h.text))
  );

  if (sectionHeadings.length > 0) {
    for (let i = 0; i < sectionHeadings.length; i++) {
      const cur = sectionHeadings[i]!;
      let endIdx = lines.length;
      for (let j = i + 1; j < sectionHeadings.length; j++) {
        if (sectionHeadings[j]!.level <= cur.level) {
          endIdx = sectionHeadings[j]!.lineIdx;
          break;
        }
      }
      const bodyLines = lines.slice(cur.lineIdx + 1, endIdx);
      const bodyTrimmed = bodyLines.join('\n').trim();
      if (SINGLE_WIKILINK_ONLY_RE.test(bodyTrimmed)) continue;
      const rawMarkdown = lines.slice(cur.lineIdx, endIdx).join('\n').trim();
      const plainPreview = markdownToPlainText(bodyTrimmed || cur.text).slice(0, 72);
      blocks.push({
        id: `sec:${cur.lineIdx}`,
        kind: 'section',
        label: cur.text,
        preview: plainPreview,
        headingLevel: cur.level,
        headingText: cur.text,
        startLine: cur.lineIdx,
        endLine: endIdx,
        rawMarkdown
      });
    }
  }

  // Also collect non-heading top-level paragraphs / bullet items (before first section or when no headings exist)
  const scanLimit = sectionHeadings.length > 0 ? sectionHeadings[0]!.lineIdx : lines.length;
  let cursor = headings[0]?.lineIdx === 0 ? 1 : 0;
  while (cursor < scanLimit) {
    while (cursor < scanLimit && !lines[cursor]!.trim()) cursor += 1;
    if (cursor >= scanLimit) break;
    const start = cursor;
    const firstLine = lines[start]!;
    if (/^\s*[-*+]\s+/.test(firstLine)) {
      cursor += 1;
      while (cursor < scanLimit && /^\s{2,}\S/.test(lines[cursor]!)) cursor += 1;
    } else {
      while (
        cursor < scanLimit &&
        lines[cursor]!.trim() &&
        !/^\s*[-*+#]/.test(lines[cursor]!)
      ) {
        cursor += 1;
      }
      if (cursor === start) cursor += 1;
    }
    const rawChunk = lines.slice(start, cursor).join('\n').trim();
    if (!rawChunk || SINGLE_WIKILINK_ONLY_RE.test(rawChunk)) continue;
    const plain = markdownToPlainText(rawChunk);
    if (!plain) continue;
    blocks.push({
      id: `para:${start}`,
      kind: 'paragraph',
      label: plain.slice(0, 34),
      preview: plain.slice(0, 72),
      headingLevel: null,
      headingText: null,
      startLine: start,
      endLine: cursor,
      rawMarkdown: rawChunk
    });
  }

  return blocks;
}

export function applyBlockExtractionToJournalMarkdown(
  contentMd: string,
  block: DaybookExtractableBlock,
  cardTitle: string
): string {
  const lines = String(contentMd ?? '').replace(/\r\n?/g, '\n').split('\n');
  const linkToken = `[[${cardTitle}]]`;
  if (block.kind === 'section') {
    const headingLine = lines[block.startLine] ?? `${'#'.repeat(block.headingLevel ?? 2)} ${block.label}`;
    const replacement = [headingLine, '', `- ${linkToken}`, ''];
    lines.splice(block.startLine, block.endLine - block.startLine, ...replacement);
  } else {
    const origFirst = lines[block.startLine] ?? '';
    const bulletMatch = /^(\s*(?:[-*+]|\d+\.)\s+)/.exec(origFirst);
    const lineReplacement = bulletMatch ? `${bulletMatch[1]}${linkToken}` : `- ${linkToken}`;
    lines.splice(block.startLine, block.endLine - block.startLine, lineReplacement);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

export function applySelectionExtractionToJournalMarkdown(
  contentMd: string,
  selectedText: string,
  cardTitle: string
): string {
  const normMd = String(contentMd ?? '').replace(/\r\n?/g, '\n');
  const needle = String(selectedText ?? '').replace(/\r\n?/g, '\n').trim();
  if (!needle) return `${normMd.trimEnd()}\n\n- [[${cardTitle}]]`;
  const idx = normMd.indexOf(needle);
  if (idx >= 0) {
    return `${normMd.slice(0, idx)}[[${cardTitle}]]${normMd.slice(idx + needle.length)}`;
  }
  return `${normMd.trimEnd()}\n\n- [[${cardTitle}]]`;
}

export function placeExistingLeafSmartlyOnDesk(deskId: string, leafId: string): Placement | null {
  const vs = useVaultStore.getState();
  const existingPlacements: Placement[] = [];
  for (const pid of vs.placementIdsByDesk.get(deskId) ?? []) {
    const p = vs.placements.get(pid);
    if (p) existingPlacements.push(p);
  }
  const anchor = getActiveDeskViewportAnchor(deskId);
  const pos = computeSmartPlacementPosition({
    existingPlacements,
    anchorX: anchor.x,
    anchorY: anchor.y
  });
  return vs.placeExistingLeafOnDesk(deskId, leafId, pos.x, pos.y);
}

export function spawnExtractedCardFromDaybook(params: {
  activeDeskId: string | null;
  daybookIso: string;
  rawExtractedMd: string;
  explicitTitle?: string;
}): { leaf: Leaf; placement: Placement | null; cardTitle: string } {
  const vs = useVaultStore.getState();
  const cardTitle = deriveExtractedCardTitle(
    params.rawExtractedMd,
    vs.leaves.values(),
    params.explicitTitle
  );
  const initialMd = buildExtractedCardMarkdown(params.rawExtractedMd, cardTitle);

  if (params.activeDeskId && vs.desks.has(params.activeDeskId)) {
    const existingPlacements: Placement[] = [];
    for (const pid of vs.placementIdsByDesk.get(params.activeDeskId) ?? []) {
      const p = vs.placements.get(pid);
      if (p) existingPlacements.push(p);
    }
    const anchor = getActiveDeskViewportAnchor(params.activeDeskId);
    const pos = computeSmartPlacementPosition({
      existingPlacements,
      anchorX: anchor.x,
      anchorY: anchor.y
    });
    const created = vs.createLeafOnDesk(params.activeDeskId, {
      x: pos.x,
      y: pos.y,
      title: cardTitle,
      initialMd,
      tags: ['日记提炼'],
      focus: false
    });
    return { leaf: created.leaf, placement: created.placement, cardTitle };
  }

  const leaf = vs.createStandaloneLeaf({
    title: cardTitle,
    initialMd,
    tags: ['日记提炼']
  });
  return { leaf, placement: null, cardTitle };
}

/**
 * Applies a structural block replacement inside the live Yjs `Y.Doc` (`XmlFragment('content')`)
 * so mounted `<CureEditor>` updates immediately with genuine CRDT tombstones and zero split-brain.
 */
export async function syncDaybookBlockReplacementIntoYDoc(
  leafId: string,
  block: DaybookExtractableBlock,
  cardTitle: string,
  updatedJournalMd: string
): Promise<void> {
  const Y = await ydocHub.loadYjs();
  const managed = ydocHub.getOrCreate(leafId, Y);
  const frag = managed.doc.getXmlFragment('content');
  let appliedInYDoc = false;

  const readNodeText = (node: unknown): string => {
    if (node instanceof Y.XmlText) return node.toString();
    if (node instanceof Y.XmlElement) {
      let acc = '';
      for (let i = 0; i < node.length; i++) acc += readNodeText(node.get(i));
      return acc;
    }
    return '';
  };

  if (managed.hasBinaryHistory || managed.seededFromMarkdown) {
    managed.doc.transact(() => {
      if (block.kind === 'section' && block.headingText) {
        const targetHeading = block.headingText.trim();
        const baseLevel = block.headingLevel ?? 2;
        for (let i = 0; i < frag.length; i++) {
          const el = frag.get(i);
          if (el instanceof Y.XmlElement && el.nodeName === 'heading' && readNodeText(el).trim() === targetHeading) {
            let end = frag.length;
            for (let j = i + 1; j < frag.length; j++) {
              const nxt = frag.get(j);
              if (nxt instanceof Y.XmlElement && nxt.nodeName === 'heading') {
                const lvl = Number(nxt.getAttribute('level') ?? 2);
                if (lvl <= baseLevel) {
                  end = j;
                  break;
                }
              }
            }
            if (end > i + 1) frag.delete(i + 1, end - (i + 1));
            const para = new Y.XmlElement('paragraph');
            para.insert(0, [new Y.XmlText(`[[${cardTitle}]]`)]);
            frag.insert(i + 1, [para]);
            appliedInYDoc = true;
            break;
          }
        }
      } else {
        const needle = markdownToPlainText(block.rawMarkdown).trim();
        for (let i = 0; i < frag.length && !appliedInYDoc; i++) {
          const el = frag.get(i);
          if (!(el instanceof Y.XmlElement)) continue;
          if ((el.nodeName === 'bullet_list' || el.nodeName === 'ordered_list') && needle) {
            for (let li = 0; li < el.length; li++) {
              const item = el.get(li);
              if (item instanceof Y.XmlElement && readNodeText(item).trim() === needle) {
                if (item.length > 0) item.delete(0, item.length);
                const para = new Y.XmlElement('paragraph');
                para.insert(0, [new Y.XmlText(`[[${cardTitle}]]`)]);
                item.insert(0, [para]);
                appliedInYDoc = true;
                break;
              }
            }
          } else if (needle && readNodeText(el).trim() === needle) {
            if (el.length > 0) el.delete(0, el.length);
            el.insert(0, [new Y.XmlText(`[[${cardTitle}]]`)]);
            appliedInYDoc = true;
          }
        }
      }
    }, 'daybook-extract');
  }

  const nextPlain = markdownToPlainText(updatedJournalMd);
  const nextTitle =
    useVaultStore.getState().leaves.get(leafId)?.title || extractTitleFromMarkdown(updatedJournalMd);
  const yjsB64 = appliedInYDoc ? ydocHub.encodeFullState(leafId, Y) : undefined;
  useVaultStore
    .getState()
    .updateLeafContentCache(leafId, updatedJournalMd, nextPlain, nextTitle, yjsB64);
}
