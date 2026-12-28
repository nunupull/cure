import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Monitor, Moon, Sun, X } from 'lucide-react';
import type { ThemePreference } from '@cure/core';
import {
  PAPER_STOCK_CHROME_HEX,
  PAPER_STOCKS,
  READING_SCALES,
  READING_VOICES,
  type PaperStockId
} from '@cure/design-tokens/paper-stocks';
import { useMobileStore } from '../store/mobileStore';
import { resolveMobilePolarity } from '../store/mobileTransport';
import { haptic } from '../utils/haptic';
import { registerMobileNestedBackHandler } from '../utils/useAndroidBackButton';
import { useEffect } from 'react';

const PAPER_SEAL_DOT: Record<PaperStockId, { light: string; dark: string }> = {
  xuan: { light: '#A92C2B', dark: '#E46A56' },
  linen: { light: '#1C6738', dark: '#54C57D' },
  porcelain: { light: '#0D6196', dark: '#48A9E6' },
  travertine: { light: '#9C2E22', dark: '#E47254' }
};

const POLARITY_ITEMS: ReadonlyArray<{
  id: ThemePreference;
  label: string;
  icon: typeof Monitor;
}> = [
  { id: 'system', label: '自动', icon: Monitor },
  { id: 'light', label: '浅色', icon: Sun },
  { id: 'dark', label: '深色', icon: Moon }
];

export function MobileAppearanceTrigger() {
  const [open, setOpen] = useState(false);
  const theme = useMobileStore((s) => s.theme);
  const setTheme = useMobileStore((s) => s.setTheme);
  const paperStock = useMobileStore((s) => s.paperStock);
  const setPaperStock = useMobileStore((s) => s.setPaperStock);
  const readingVoice = useMobileStore((s) => s.readingVoice);
  const setReadingVoice = useMobileStore((s) => s.setReadingVoice);
  const readingScale = useMobileStore((s) => s.readingScale);
  const setReadingScale = useMobileStore((s) => s.setReadingScale);

  const polarity = resolveMobilePolarity(theme);

  useEffect(() => {
    if (!open) return;
    return registerMobileNestedBackHandler(() => {
      setOpen(false);
      return true;
    });
  }, [open]);

  return (
    <>
      <button
        type="button"
        aria-label="纸墨与排版"
        aria-expanded={open}
        onClick={() => {
          haptic(6);
          setOpen(true);
        }}
        className="inline-flex min-h-[44px] items-center gap-1 rounded-[10px] bg-sunken px-3 text-[13px] font-semibold tracking-tight text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-paper"
      >
        <span className="font-serif text-[14px] leading-none text-ink">Aa</span>
        <span className="text-[12px]">纸墨</span>
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="fixed inset-0 z-[60] flex flex-col justify-end bg-[var(--surface-scrim)] backdrop-blur-[2px]"
            onClick={() => setOpen(false)}
          >
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-label="纸墨与排版"
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              transition={{ type: 'spring', stiffness: 360, damping: 34 }}
              onClick={(e) => e.stopPropagation()}
              style={{ backgroundColor: 'var(--surface-elevated)' }}
              className="cure-safe-bottom w-full space-y-3.5 rounded-t-[20px] border-t border-[var(--hairline-strong)] p-4 shadow-[var(--shadow-modal)] md:mx-auto md:max-w-[480px]"
            >
              <div className="flex items-center justify-between">
                <span className="text-[15px] font-semibold text-ink">纸墨与排版</span>
                <button
                  type="button"
                  aria-label="关闭纸墨与排版"
                  onClick={() => setOpen(false)}
                  className="flex h-11 w-11 items-center justify-center rounded-[8px] bg-sunken text-ink-secondary"
                >
                  <X size={16} strokeWidth={1.65} />
                </button>
              </div>

              {/* 4 Paper Stocks */}
              <div className="grid grid-cols-4 gap-2">
                {PAPER_STOCKS.map((s) => {
                  const active = paperStock === s.id;
                  const swatchBg = PAPER_STOCK_CHROME_HEX[s.id][polarity];
                  const swatchDot = PAPER_SEAL_DOT[s.id][polarity];
                  return (
                    <button
                      key={s.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        haptic(6);
                        setPaperStock(s.id);
                      }}
                      className="flex min-h-[54px] flex-col items-center justify-center gap-1.5 rounded-[12px] p-2 transition-colors"
                      style={{
                        backgroundColor: 'var(--surface-paper)',
                        boxShadow: active
                          ? '0 0 0 1.5px var(--accent-seal)'
                          : '0 0 0 1px var(--hairline-strong)'
                      }}
                    >
                      <span
                        className="flex h-5 w-8 items-center justify-end rounded-[5px] pr-1 ring-1 ring-black/10"
                        style={{ backgroundColor: swatchBg }}
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: swatchDot }}
                        />
                      </span>
                      <span className="text-[12.5px] font-semibold text-ink">{s.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* Polarity */}
              <div className="grid grid-cols-3 gap-1 rounded-[12px] bg-sunken p-1">
                {POLARITY_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active = theme === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        haptic(6);
                        setTheme(item.id);
                      }}
                      className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-[8px] text-[13px] font-medium transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                        color: active ? 'var(--ink-primary)' : 'var(--ink-muted)'
                      }}
                    >
                      <Icon size={14} strokeWidth={1.65} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* 3 Reading Voices */}
              <div className="grid grid-cols-3 gap-1 rounded-[12px] bg-sunken p-1">
                {READING_VOICES.map((v) => {
                  const active = readingVoice === v.id;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        haptic(6);
                        setReadingVoice(v.id);
                      }}
                      className="min-h-[44px] rounded-[8px] text-[13px] font-medium transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                        color: active ? 'var(--ink-primary)' : 'var(--ink-muted)'
                      }}
                    >
                      {v.label}
                    </button>
                  );
                })}
              </div>

              {/* 3 Reading Scales */}
              <div className="grid grid-cols-3 gap-1 rounded-[12px] bg-sunken p-1">
                {READING_SCALES.map((sc) => {
                  const active = readingScale === sc.id;
                  return (
                    <button
                      key={sc.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        haptic(6);
                        setReadingScale(sc.id);
                      }}
                      className="min-h-[44px] rounded-[8px] text-[13px] font-medium transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                        color: active ? 'var(--ink-primary)' : 'var(--ink-muted)'
                      }}
                    >
                      {sc.label}
                    </button>
                  );
                })}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
