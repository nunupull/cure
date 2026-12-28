/**
 * Outbound card & manuscript sharing for Cure Mobile:
 * - Bridges directly to Android's native `Intent.ACTION_SEND` chooser + `FileProvider`
 *   via `CureIntentBridge.sharePayload`, with graceful Web Share / Blob download fallback
 * - Renders high-DPI warm Xuan-paper (`#f8f5ef`) + vermilion seal (`#b93a2c`) quote image cards
 * - Exports whole whiteboard desks as assembled `.md` manuscripts with live transclusions expanded
 */

import { Capacitor } from '@capacitor/core';
import {
  assembleManuscriptMarkdown,
  compileManuscriptCitations,
  expandMarkdownTransclusions,
  getMergedLeafTags,
  markdownToPlainText,
  projectDeskToManuscript,
  type CitationStyle,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Source,
  type Thread
} from '@cure/core';
import { base64ToBytes } from '@cure/sync-protocol';
import { CureIntentBridge, type OutboundSharePayloadOptions } from './cureIntentPlugin';
import { isNativeMobileRuntime } from './mobileHttp';

function sanitizeShareFilename(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[\\/:*?"<>|]+/g, '-').slice(0, 64);
  return cleaned || fallback;
}

export async function shareNativeOrWebPayload(
  payload: OutboundSharePayloadOptions
): Promise<{ ok: boolean; mode: 'native' | 'web-share' | 'download' | 'clipboard' }> {
  if (isNativeMobileRuntime() && Capacitor.isPluginAvailable('CureIntentBridge')) {
    const res = await CureIntentBridge.sharePayload(payload);
    return { ok: Boolean(res.shared), mode: 'native' };
  }

  const hasFile = Boolean(payload.base64 || payload.fileContent);
  const mime = payload.mime || (hasFile ? 'application/octet-stream' : 'text/plain');
  const filename = payload.filename || 'cure-share.txt';

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      if (hasFile) {
        const rawBytes = payload.base64
          ? base64ToBytes(payload.base64)
          : new TextEncoder().encode(payload.fileContent ?? '');
        const copy = new Uint8Array(rawBytes.byteLength);
        copy.set(rawBytes);
        const file = new File([copy], filename, { type: mime });
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          await navigator.share({
            title: payload.subject || payload.title,
            text: payload.text,
            files: [file]
          });
          return { ok: true, mode: 'web-share' };
        }
      } else if (payload.text) {
        await navigator.share({
          title: payload.subject || payload.title,
          text: payload.text
        });
        return { ok: true, mode: 'web-share' };
      }
    } catch {
      // User cancelled or Web Share rejected -> fall through cleanly
    }
  }

  if (hasFile && typeof document !== 'undefined') {
    const rawBytes = payload.base64
      ? base64ToBytes(payload.base64)
      : new TextEncoder().encode(payload.fileContent ?? '');
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return { ok: true, mode: 'download' };
  }

  if (payload.text && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(payload.text);
    return { ok: true, mode: 'clipboard' };
  }
  return { ok: false, mode: 'clipboard' };
}

function wrapCanvasParagraphLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const paragraphs = text.replace(/\r\n?/g, '\n').split('\n');
  const lines: string[] = [];
  for (const para of paragraphs) {
    const trimmed = para.trimEnd();
    if (!trimmed) {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      continue;
    }
    let current = '';
    const tokens = trimmed.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]|[A-Za-z0-9_'-]+|\s+|./g) ?? [];
    for (const tok of tokens) {
      const candidate = current + tok;
      if (current && ctx.measureText(candidate).width > maxWidth) {
        lines.push(current.trimEnd());
        current = tok.trimStart();
      } else {
        current = candidate;
      }
    }
    if (current.trim()) lines.push(current.trimEnd());
  }
  return lines.slice(0, 46);
}

export function renderXuanPaperQuotePngBase64(params: {
  title: string;
  bodyText: string;
  tags?: string[];
  sourceLabel?: string | null;
}): string {
  const width = 960;
  const padX = 84;
  const innerWidth = width - padX * 2;
  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  if (!mCtx) throw new Error('当前环境不支持生成分享图片');

  const bodyFont = '400 32px "Noto Serif SC", "Songti SC", Georgia, serif';
  const titleFont = '600 42px "Noto Serif SC", "Songti SC", Georgia, serif';
  mCtx.font = titleFont;
  const cleanTitle = (params.title || '').trim();
  const cleanBody = (params.bodyText || '').trim();
  const showTitle = Boolean(cleanTitle && cleanBody !== cleanTitle);
  const titleLines = showTitle ? wrapCanvasParagraphLines(mCtx, cleanTitle, innerWidth).slice(0, 3) : [];

  mCtx.font = bodyFont;
  const bodyLines = wrapCanvasParagraphLines(mCtx, cleanBody || cleanTitle || 'Cure 纸卡', innerWidth);

  const titleHeight = titleLines.length > 0 ? titleLines.length * 58 + 28 : 0;
  const bodyHeight = Math.max(1, bodyLines.length) * 52;
  const tags = (params.tags ?? []).slice(0, 5);
  const metaHeight = (tags.length > 0 ? 54 : 0) + (params.sourceLabel ? 46 : 0);
  const height = Math.max(540, 150 + titleHeight + bodyHeight + metaHeight + 130);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('画布初始化失败');

  // Warm Xuan-paper surface & inner editorial border
  ctx.fillStyle = '#f8f5ef';
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = '#dfd7c8';
  ctx.lineWidth = 2;
  ctx.strokeRect(34, 34, width - 68, height - 68);

  // Vermilion vertical accent rule at top-left
  ctx.fillStyle = '#b93a2c';
  ctx.fillRect(padX, 78, 44, 5);

  let cursorY = 136;
  if (titleLines.length > 0) {
    ctx.font = titleFont;
    ctx.fillStyle = '#1f1c18';
    for (const line of titleLines) {
      cursorY += 48;
      ctx.fillText(line, padX, cursorY);
      cursorY += 10;
    }
    cursorY += 20;
  }

  ctx.font = bodyFont;
  ctx.fillStyle = '#2c2722';
  for (const line of bodyLines) {
    if (!line) {
      cursorY += 26;
      continue;
    }
    cursorY += 44;
    ctx.fillText(line, padX, cursorY);
    cursorY += 8;
  }

  if (params.sourceLabel) {
    cursorY += 42;
    ctx.font = '400 24px system-ui, sans-serif';
    ctx.fillStyle = '#6b6359';
    ctx.fillText(`— ${params.sourceLabel}`, padX, cursorY);
  }

  if (tags.length > 0) {
    cursorY += 46;
    ctx.font = '500 23px system-ui, sans-serif';
    ctx.fillStyle = '#8b3a2f';
    ctx.fillText(tags.map((t) => `#${t}`).join('   '), padX, cursorY);
  }

  // Subtle bottom editorial colophon & vermilion seal square
  const footerY = height - 68;
  ctx.fillStyle = '#b93a2c';
  ctx.fillRect(width - padX - 24, footerY - 20, 22, 22);
  ctx.font = '500 22px system-ui, sans-serif';
  ctx.fillStyle = '#8c8377';
  ctx.fillText('Cure · 空间白板与长文写作', padX, footerY);

  const dataUrl = canvas.toDataURL('image/png');
  return dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
}

export async function shareCardMarkdown(
  leaf: Leaf,
  allLeaves: ReadonlyArray<Leaf>
): Promise<{ ok: boolean; mode: string }> {
  const expanded = leaf.contentMd.includes('![[')
    ? expandMarkdownTransclusions(leaf.contentMd, allLeaves, { currentLeafId: leaf.id })
    : leaf.contentMd;
  return shareNativeOrWebPayload({
    title: '分享纸卡文本',
    subject: leaf.title || 'Cure 纸卡',
    text: expanded.trim() || leaf.title
  });
}

export async function shareCardAsQuoteImage(params: {
  leaf: Leaf;
  allLeaves: ReadonlyArray<Leaf>;
  sourceTitle?: string | null;
}): Promise<{ ok: boolean; mode: string }> {
  const expanded = params.leaf.contentMd.includes('![[')
    ? expandMarkdownTransclusions(params.leaf.contentMd, params.allLeaves, {
        currentLeafId: params.leaf.id
      })
    : params.leaf.contentMd;
  const plain = markdownToPlainText(expanded);
  const sourceLabel = params.sourceTitle
    ? `${params.sourceTitle}${params.leaf.sourcePage ? ` · 第 ${params.leaf.sourcePage} 页` : ''}`
    : null;
  const base64 = renderXuanPaperQuotePngBase64({
    title: params.leaf.title,
    bodyText: plain,
    tags: getMergedLeafTags(params.leaf),
    sourceLabel
  });
  const filename = `${sanitizeShareFilename(params.leaf.title || '纸卡', '纸卡')}-引文卡.png`;
  return shareNativeOrWebPayload({
    title: '分享宣纸引文图片',
    subject: params.leaf.title || 'Cure 纸卡',
    filename,
    mime: 'image/png',
    base64
  });
}

export function buildMobileDeskManuscriptMarkdown(params: {
  desk: Desk;
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
  leaves: Leaf[];
  sources?: Source[];
  citationStyle?: CitationStyle;
}): string {
  const deskFolios = params.folios.filter((f) => f.deskId === params.desk.id);
  const deskPlacements = params.placements.filter((p) => p.deskId === params.desk.id);
  const deskThreads = params.threads.filter((t) => t.deskId === params.desk.id);
  const leavesById = new Map(params.leaves.map((l) => [l.id, l]));
  const projection = projectDeskToManuscript({
    desk: params.desk,
    folios: deskFolios,
    placements: deskPlacements,
    threads: deskThreads,
    leavesById
  });
  const rawMd = assembleManuscriptMarkdown(projection, {
    includeFrontmatter: true,
    asideStyle: 'footnotes'
  });
  let expandedMd = rawMd.includes('![[')
    ? expandMarkdownTransclusions(rawMd, params.leaves)
    : rawMd;
  if (expandedMd.includes('@')) {
    const compiled = compileManuscriptCitations(
      [expandedMd],
      params.sources ?? [],
      params.citationStyle ?? 'gbt7714'
    );
    if (compiled.entries.length > 0) {
      expandedMd = `${compiled.transformMarkdown(expandedMd).trimEnd()}\n\n${compiled.formatBibliographyMarkdown('参考文献')}\n`;
    }
  }
  return expandedMd;
}

export async function shareDeskManuscriptMarkdown(params: {
  desk: Desk;
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
  leaves: Leaf[];
  sources?: Source[];
  citationStyle?: CitationStyle;
}): Promise<{ ok: boolean; mode: string }> {
  const expandedMd = buildMobileDeskManuscriptMarkdown(params);
  const filename = `${sanitizeShareFilename(params.desk.title || '未命名白板', '未命名白板')}.md`;
  return shareNativeOrWebPayload({
    title: `导出长文 · ${params.desk.title}`,
    subject: params.desk.title,
    filename,
    mime: 'text/markdown',
    fileContent: expandedMd
  });
}
