import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { MessageSquarePlus, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useMobileStore } from '../store/mobileStore';

export function ImageLightbox() {
  const img = useMobileStore((s) => s.lightboxImage);
  const setImg = useMobileStore((s) => s.setLightboxImage);
  const placements = useMobileStore((s) => s.placements);
  const openCapture = useMobileStore((s) => s.openCapture);
  const [zoomed, setZoomed] = useState(false);

  const placementId = img?.leafId
    ? placements.find((p) => p.leafId === img.leafId)?.id ?? null
    : null;

  return (
    <AnimatePresence>
      {img && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label={img.title || '图片预览'}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-50 flex flex-col bg-black/95 text-white"
          onClick={() => {
            setZoomed(false);
            setImg(null);
          }}
        >
          <div
            className="cure-safe-top flex items-center justify-between px-4 py-3"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-white/90">
              {img.title || '图片预览'}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label={zoomed ? '还原缩放' : '放大查看'}
                onClick={() => setZoomed((z) => !z)}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-white/12 text-white"
              >
                {zoomed ? <ZoomOut size={16} /> : <ZoomIn size={16} />}
              </button>
              {placementId && (
                <button
                  type="button"
                  onClick={() => {
                    setZoomed(false);
                    setImg(null);
                    openCapture(placementId);
                  }}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-full bg-white/15 px-3.5 text-[12px] font-medium text-white"
                >
                  <MessageSquarePlus size={13.5} />
                  挂旁注
                </button>
              )}
              <button
                type="button"
                aria-label="关闭大图"
                onClick={() => {
                  setZoomed(false);
                  setImg(null);
                }}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-white/12 text-white"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          <div
            className="flex flex-1 items-center justify-center overflow-auto p-3"
            onClick={(e) => {
              e.stopPropagation();
              setZoomed((z) => !z);
            }}
          >
            <img
              src={img.src}
              alt={img.title}
              className="max-h-full rounded-[8px] object-contain transition-transform duration-200"
              style={{
                maxWidth: zoomed ? 'none' : '100%',
                width: zoomed ? '180%' : 'auto'
              }}
            />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
