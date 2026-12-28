import type { PDFDocumentProxy } from 'pdfjs-dist';
import { AnimatePresence, motion } from 'motion/react';
import { ListTree, X } from 'lucide-react';

export interface MobilePdfOutlineItem {
  id: string;
  title: string;
  page: number;
  depth: number;
}

interface RawOutlineNode {
  title?: string;
  dest?: string | unknown[] | null;
  items?: RawOutlineNode[];
}

async function resolveDestPageNumber(
  pdfDoc: PDFDocumentProxy,
  dest: string | unknown[] | null | undefined
): Promise<number | null> {
  if (!dest) return null;
  try {
    const resolved = typeof dest === 'string' ? await pdfDoc.getDestination(dest) : dest;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const targetRef = resolved[0];
    if (typeof targetRef === 'number' && Number.isFinite(targetRef)) {
      return Math.max(1, Math.min(pdfDoc.numPages, Math.floor(targetRef) + 1));
    }
    if (targetRef && typeof targetRef === 'object') {
      const idx = await pdfDoc.getPageIndex(targetRef as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
      if (Number.isFinite(idx)) {
        return Math.max(1, Math.min(pdfDoc.numPages, idx + 1));
      }
    }
  } catch {
    // ignore unresolvable named destination
  }
  return null;
}

export async function resolveMobilePdfOutline(
  pdfDoc: PDFDocumentProxy
): Promise<MobilePdfOutlineItem[]> {
  try {
    const raw = (await pdfDoc.getOutline()) as RawOutlineNode[] | null;
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: MobilePdfOutlineItem[] = [];
    let seq = 0;

    const walk = async (nodes: RawOutlineNode[], depth: number): Promise<void> => {
      for (const node of nodes) {
        if (out.length >= 240) return;
        const cleanTitle = (node.title ?? '').replace(/\s+/g, ' ').trim();
        const page = await resolveDestPageNumber(pdfDoc, node.dest);
        if (cleanTitle && page !== null) {
          seq += 1;
          out.push({
            id: `toc-${seq}-${page}`,
            title: cleanTitle,
            page,
            depth: Math.min(depth, 3)
          });
        }
        if (Array.isArray(node.items) && node.items.length > 0 && depth < 4) {
          await walk(node.items, depth + 1);
        }
      }
    };

    await walk(raw, 0);
    return out;
  } catch {
    return [];
  }
}

export function MobilePdfOutlineDrawer({
  open,
  items,
  currentPage,
  onClose,
  onSelectPage
}: {
  open: boolean;
  items: MobilePdfOutlineItem[];
  currentPage: number;
  onClose: () => void;
  onSelectPage: (page: number) => void;
}) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-50 flex flex-col justify-end bg-[var(--surface-scrim)] backdrop-blur-[2px]"
          onClick={onClose}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="文献章节目录"
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 34 }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-shell)' }}
            className="cure-safe-bottom flex max-h-[76vh] w-full flex-col rounded-t-[22px] border-t border-[var(--hairline-strong)] md:mx-auto md:max-w-[560px]"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-3">
              <div className="flex items-center gap-2">
                <ListTree size={16} style={{ color: 'var(--accent-indigo)' }} />
                <span className="text-[14.5px] font-semibold text-ink">文献章节目录</span>
                <span className="cure-tabular rounded-full bg-sunken px-2 py-0.5 text-[12px] font-medium text-ink-muted">
                  {items.length}
                </span>
              </div>
              <button
                type="button"
                aria-label="关闭目录"
                onClick={onClose}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-paper text-ink-secondary ring-1 ring-[var(--hairline)]"
              >
                <X size={16} />
              </button>
            </div>

            <div className="cure-no-scrollbar flex-1 space-y-1 overflow-y-auto px-3 py-3">
              {items.length === 0 ? (
                <div className="py-12 text-center text-[13.5px] text-ink-muted">
                  该 PDF 文件未内嵌章节目录书签
                </div>
              ) : (
                items.map((item, idx) => {
                  const nextItem = items[idx + 1];
                  const isActive =
                    currentPage >= item.page && (!nextItem || currentPage < nextItem.page);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onSelectPage(item.page);
                        onClose();
                      }}
                      style={{
                        paddingLeft: `${12 + item.depth * 14}px`,
                        backgroundColor: isActive ? 'var(--accent-seal-soft)' : 'transparent',
                        color: isActive ? 'var(--accent-seal)' : 'var(--ink-primary)'
                      }}
                      className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[11px] pr-3 text-left transition-colors active:bg-sunken"
                    >
                      <span className="truncate text-[13.5px] font-medium">{item.title}</span>
                      <span className="cure-tabular shrink-0 rounded-full bg-paper px-2 py-0.5 text-[12px] font-semibold text-ink-muted ring-1 ring-[var(--hairline)]">
                        {item.page}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
