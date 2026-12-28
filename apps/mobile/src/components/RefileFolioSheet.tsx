import { AnimatePresence, motion } from 'motion/react';
import { FolderOpen } from 'lucide-react';
import type { Folio } from '@cure/core';

export function RefileFolioSheet({
  placementId,
  folios,
  onSelectFolio,
  onClose
}: {
  placementId: string | null;
  folios: Folio[];
  onSelectFolio: (placementId: string, folioId: string) => Promise<void>;
  onClose: () => void;
}) {
  return (
    <AnimatePresence>
      {placementId && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 z-50 flex items-end bg-[var(--surface-scrim)] p-3"
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="改归入其他分组"
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-paper)' }}
            className="cure-safe-bottom cure-paper-card w-full rounded-[20px] p-4"
          >
            <div className="mb-3 flex items-center gap-2 text-[13.5px] font-semibold text-ink">
              <FolderOpen size={15} style={{ color: 'var(--accent-seal)' }} />
              <span>改归入其他分组</span>
            </div>
            <div className="space-y-1.5">
              {folios.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={async () => {
                    await onSelectFolio(placementId, f.id);
                    onClose();
                  }}
                  className="flex min-h-[44px] w-full items-center justify-between rounded-[12px] bg-sunken/70 px-3.5 py-2.5 text-left text-[14px] font-medium text-ink active:bg-sunken"
                >
                  <span className="truncate">{f.title}</span>
                </button>
              ))}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
