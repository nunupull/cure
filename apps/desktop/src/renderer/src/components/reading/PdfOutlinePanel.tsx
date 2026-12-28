import { useEffect, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { ChevronDown, ChevronRight, ListTree, X } from 'lucide-react';

interface RawPdfOutlineNode { title: string; dest: string | unknown[] | null; items?: RawPdfOutlineNode[]; }
export interface ResolvedPdfOutlineItem { id: string; title: string; page: number | null; children: ResolvedPdfOutlineItem[]; }

async function resolveOutlineDestPage(pdfDoc: PDFDocumentProxy, dest: string | unknown[] | null): Promise<number | null> {
  if (!dest) return null;
  try {
    const explicit = typeof dest === 'string' ? await pdfDoc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || explicit.length === 0) return null;
    const ref = explicit[0];
    if (typeof ref === 'number' && Number.isFinite(ref)) return Math.max(1, Math.floor(ref) + 1);
    if (ref && typeof ref === 'object') {
      return (await pdfDoc.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0])) + 1;
    }
    return null;
  } catch { return null; }
}

async function resolveOutlineTree(pdfDoc: PDFDocumentProxy, nodes: RawPdfOutlineNode[], prefix = 'toc'): Promise<ResolvedPdfOutlineItem[]> {
  const out: ResolvedPdfOutlineItem[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const id = `${prefix}-${i}`;
    const [page, children] = await Promise.all([
      resolveOutlineDestPage(pdfDoc, n.dest),
      n.items && n.items.length > 0 ? resolveOutlineTree(pdfDoc, n.items, id) : Promise.resolve([])
    ]);
    out.push({ id, title: String(n.title || '').replace(/\s+/g, ' ').trim() || '未命名章节', page, children });
  }
  return out;
}

export interface PdfOutlinePanelProps {
  pdfDoc: PDFDocumentProxy | null; currentPage: number;
  onSelectPage: (page: number) => void; onClose: () => void;
}

export function PdfOutlinePanel({ pdfDoc, currentPage, onSelectPage, onClose }: PdfOutlinePanelProps) {
  const [items, setItems] = useState<ResolvedPdfOutlineItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!pdfDoc) { setItems([]); return; }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const raw = (await pdfDoc.getOutline()) as RawPdfOutlineNode[] | null;
        const resolved = raw && raw.length > 0 ? await resolveOutlineTree(pdfDoc, raw) : [];
        if (!cancelled) setItems(resolved);
      } catch { if (!cancelled) setItems([]); }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [pdfDoc]);

  const toggleCollapse = (id: string): void => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderNode = (node: ResolvedPdfOutlineItem, depth: number) => {
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsedIds.has(node.id);
    const isCurrent = node.page !== null && node.page === currentPage;
    return (
      <div key={node.id}>
        <div
          className="group flex items-center gap-1 rounded-[var(--radius-xs)] py-1 pr-2 text-[12px]"
          style={{
            paddingLeft: `${8 + Math.min(depth, 4) * 12}px`,
            backgroundColor: isCurrent ? 'var(--accent-seal-soft)' : undefined,
            color: isCurrent ? 'var(--accent-seal)' : 'var(--ink-primary)'
          }}
        >
          {hasChildren ? (
            <button
              type="button"
              aria-label={isCollapsed ? '展开子章节' : '收起子章节'}
              onClick={() => toggleCollapse(node.id)}
              className="cure-wash shrink-0 rounded-[var(--radius-xs)] p-0.5 text-ink-secondary"
            >
              {isCollapsed ? <ChevronRight size={12} strokeWidth={1.65} /> : <ChevronDown size={12} strokeWidth={1.65} />}
            </button>
          ) : (
            <span className="w-4 shrink-0" />
          )}
          <button
            type="button"
            disabled={node.page === null}
            onClick={() => {
              if (node.page !== null) onSelectPage(node.page);
            }}
            title={node.title}
            className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left disabled:opacity-50"
          >
            <span className="truncate font-medium">{node.title}</span>
            {node.page !== null && (
              <span className="cure-tabular shrink-0 text-[12px] text-ink-secondary">
                {node.page}
              </span>
            )}
          </button>
        </div>
        {hasChildren && !isCollapsed && (
          <div>{node.children.map((child) => renderNode(child, depth + 1))}</div>
        )}
      </div>
    );
  };

  return (
    <aside
      aria-label="PDF 章节目录"
      className="flex w-56 shrink-0 flex-col border-r border-[var(--hairline)] bg-paper/95 text-[12px]"
    >
      <div className="flex items-center justify-between border-b border-[var(--hairline)] px-3 py-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
          <ListTree size={13.5} strokeWidth={1.65} style={{ color: 'var(--accent-seal)' }} />
          目录
        </span>
        <button
          type="button"
          aria-label="关闭目录"
          onClick={onClose}
          className="cure-wash rounded-[var(--radius-xs)] p-0.5 text-ink-secondary"
        >
          <X size={13.5} strokeWidth={1.65} />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-1.5">
        {loading ? (
          <div className="px-2 py-6 text-center text-[12px] text-ink-secondary">正在读取章节目录…</div>
        ) : items.length === 0 ? (
          <div className="px-3 py-8 text-center text-[12px] leading-relaxed text-ink-secondary">
            此 PDF 未内嵌章节书签目录，可在上方页码框输入页码直接跳转。
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">{items.map((n) => renderNode(n, 0))}</div>
        )}
      </div>
    </aside>
  );
}
