import { toast } from 'sonner';
import {
  extractMarkdownHeadings,
  parseWikiLinkTarget,
  slugifyMarkdownHeading
} from '@cure/core';

export { extractMarkdownHeadings, slugifyMarkdownHeading };

export interface EditorParsedWikiLink {
  rawTarget: string;
  title: string;
  section: string | null;
  alias: string | null;
  displayLabel: string;
}

export function isElectronRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { cureApi?: unknown }).cureApi)
  );
}

export async function resolveBrowserBlobUrl(blobId: string, mime: string): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  try {
    const { desktopApi } = await import('../store/api');
    return await desktopApi.resolveBlobUrl(blobId, mime);
  } catch {
    return null;
  }
}

export function escapeHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Parses inner `[[...]]` content via `@cure/core`'s `parseWikiLinkTarget`, supporting
 * `[[卡片]]`, `[[卡片|别名]]`, `[[卡片#小节]]`, `[[卡片#小节|别名]]`, and escaped table pipes `\|`.
 */
export function parseEditorWikiLink(rawInner: string): EditorParsedWikiLink | null {
  const normalized = rawInner.replace(/\\\|/g, '|').trim();
  if (!normalized) return null;
  const parts = parseWikiLinkTarget(normalized);
  if (!parts.title && !parts.section) return null;

  const rawTarget = parts.section ? `${parts.title}#${parts.section}` : parts.title;
  const displayLabel =
    parts.alias ??
    (parts.title && parts.section
      ? `${parts.title} · ${parts.section}`
      : parts.section
        ? `#${parts.section}`
        : parts.title);

  return {
    rawTarget,
    title: parts.title,
    section: parts.section,
    alias: parts.alias,
    displayLabel
  };
}

export function renderWikiLinkSpanHtml(rawInner: string): string | null {
  const parsed = parseEditorWikiLink(rawInner);
  if (!parsed) return null;
  const safeTarget = escapeHtmlAttr(parsed.rawTarget);
  const safeLabel = escapeHtmlAttr(parsed.displayLabel);
  const sectionAttr = parsed.section
    ? ` data-wikilink-section="${escapeHtmlAttr(parsed.section)}"`
    : '';
  return `<span class="cure-wikilink" data-wikilink="${safeTarget}"${sectionAttr} role="link" tabindex="0" title="跳转至卡片：${safeTarget}">${safeLabel}</span>`;
}

function scrollHeadingIntoViewIfPresent(section: string): void {
  if (typeof document === 'undefined' || !section.trim()) return;
  const targetSlug = slugifyMarkdownHeading(section);
  const targetLower = section.trim().toLowerCase();
  const tryScroll = (): boolean => {
    const headings = document.querySelectorAll<HTMLElement>(
      '.cure-prose h1, .cure-prose h2, .cure-prose h3, .cure-prose h4'
    );
    for (const el of headings) {
      const txt = (el.textContent ?? '').trim();
      if (!txt) continue;
      if (txt.toLowerCase() === targetLower || slugifyMarkdownHeading(txt) === targetSlug) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return true;
      }
    }
    return false;
  };
  if (!tryScroll()) {
    window.setTimeout(() => {
      if (!tryScroll()) window.setTimeout(tryScroll, 150);
    }, 80);
  }
}

export async function navigateToWikiLink(rawTarget: string): Promise<void> {
  if (typeof window === 'undefined') return;
  const parsed = parseEditorWikiLink(rawTarget);
  if (!parsed) return;

  if (!parsed.title && parsed.section) {
    scrollHeadingIntoViewIfPresent(parsed.section);
    return;
  }

  const [{ useVaultStore }, { useUiStore }, { desktopApi }] = await Promise.all([
    import('../store/vaultStore'),
    import('../store/uiStore'),
    import('../store/api')
  ]);

  const vs = useVaultStore.getState() as ReturnType<typeof useVaultStore.getState> & {
    jumpToWikiLink?: (target: string) => Promise<unknown>;
  };
  if (typeof vs.jumpToWikiLink === 'function') {
    await vs.jumpToWikiLink(parsed.rawTarget);
    if (parsed.section) {
      scrollHeadingIntoViewIfPresent(parsed.section);
    }
    return;
  }

  const needle = parsed.title.toLowerCase();
  const ui = useUiStore.getState();
  const matched = [...vs.leaves.values()].find(
    (l) => l.deletedAtHlc === null && l.title.trim().toLowerCase() === needle
  );

  if (matched) {
    await vs.jumpToLeafLocation(matched.id);
    if (parsed.section) scrollHeadingIntoViewIfPresent(parsed.section);
    return;
  }

  const hits = await desktopApi.searchLeaves(parsed.title, 10).catch(() => []);
  const exact = hits.find((h) => h.title.trim().toLowerCase() === needle);
  if (exact) {
    await vs.jumpToLeafLocation(exact.leafId);
    if (parsed.section) scrollHeadingIntoViewIfPresent(parsed.section);
    return;
  }

  toast(`未找到卡片「${parsed.title}」`, {
    action: ui.activeDeskId
      ? {
          label: '新建',
          onClick: () => {
            const deskId = useUiStore.getState().activeDeskId;
            if (!deskId) return;
            const headingSuffix = parsed.section ? `\n\n### ${parsed.section}\n\n` : '\n\n';
            const { placement } = vs.createLeafOnDesk(deskId, {
              initialMd: `## ${parsed.title}${headingSuffix}`,
              focus: true
            });
            ui.selectSinglePlacement(placement.id);
            ui.requestScrollToPlacement(placement.id);
          }
        }
      : undefined
  });
}

/* ---------- Safe Image & `cure-blob://` URI Resolution ---------- */

const VALID_BLOB_ID_RE = /^[0-9a-f]{32,128}$/i;
const SAFE_RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,[a-z0-9+/=\s]+$/i;

export function parseCureBlobRef(rawSrc: string): { blobId: string; mime: string } | null {
  const trimmed = rawSrc.trim();
  if (!trimmed.toLowerCase().startsWith('cure-blob://')) return null;
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    const segs = u.pathname
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
    let candidate = '';
    if (segs.length === 0 && VALID_BLOB_ID_RE.test(host)) {
      candidate = host;
    } else if (segs.length === 1 && (host === '' || host === 'vault' || host === 'blobs')) {
      candidate = segs[0]!;
    }
    if (!VALID_BLOB_ID_RE.test(candidate)) return null;
    const requestedMime = u.searchParams.get('type')?.trim() || 'image/png';
    const safeMime = /^image\/[a-z0-9.+-]+$/i.test(requestedMime) ? requestedMime : 'image/png';
    return { blobId: candidate.toLowerCase(), mime: safeMime };
  } catch {
    return null;
  }
}

export function sanitizeEditorImageSrc(rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed || trimmed.length > 8 * 1024 * 1024) return null;
  if (trimmed.toLowerCase().startsWith('cure-blob://')) {
    return parseCureBlobRef(trimmed) ? trimmed : null;
  }
  if (/^https?:\/\//i.test(trimmed) || /^blob:/i.test(trimmed)) {
    return trimmed;
  }
  if (SAFE_RASTER_DATA_URI_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function resolveInitialDisplayImageSrc(rawSrc: string): {
  displaySrc: string;
  blobId: string | null;
  mime: string;
} {
  const blobRef = parseCureBlobRef(rawSrc);
  if (!blobRef) {
    return { displaySrc: rawSrc, blobId: null, mime: 'image/png' };
  }
  const canonicalElectronUrl = `cure-blob://vault/${blobRef.blobId}?type=${encodeURIComponent(blobRef.mime)}`;
  return {
    displaySrc: canonicalElectronUrl,
    blobId: blobRef.blobId,
    mime: blobRef.mime
  };
}
