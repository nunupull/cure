import { Check } from 'lucide-react';
import { STARTER_CARD_TEMPLATES } from '@cure/core';
import { formatVoiceDuration } from '../utils/useVoiceMemoRecorder';

export function TearCaptureVoiceBanners({
  recordingMemo,
  elapsedSec,
  uploading,
  listening,
  voiceNotice,
  onCancelMemo,
  onSaveMemo,
  onSwitchToRawMemo
}: {
  recordingMemo: boolean;
  elapsedSec: number;
  uploading: boolean;
  listening: boolean;
  voiceNotice: string | null;
  onCancelMemo: () => void;
  onSaveMemo: () => void;
  onSwitchToRawMemo: () => void;
}) {
  return (
    <>
      {recordingMemo && (
        <div className="mt-2 mb-1 flex items-center justify-between gap-2 rounded-[12px] bg-[var(--accent-seal-soft)] px-3 py-2 text-[12.5px] font-medium text-[var(--accent-seal)]">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--accent-seal)]" />
            <span className="cure-tabular font-semibold">
              录音中 {formatVoiceDuration(elapsedSec)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onCancelMemo}
              className="min-h-[34px] rounded-full bg-paper px-2.5 text-[12px] font-medium text-ink-secondary"
            >
              取消
            </button>
            <button
              type="button"
              disabled={uploading}
              onClick={onSaveMemo}
              className="inline-flex min-h-[34px] items-center gap-1 rounded-full bg-[var(--accent-seal)] px-3 text-[12px] font-semibold text-[var(--ink-on-seal)]"
            >
              <Check size={13} />
              <span>保存语音卡</span>
            </button>
          </div>
        </div>
      )}

      {listening && !recordingMemo && (
        <div className="mt-2 mb-1 flex items-center justify-between gap-2 rounded-full bg-[var(--accent-seal-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-seal)]">
          <span>正在听写… 点击话筒结束</span>
          <button
            type="button"
            onClick={onSwitchToRawMemo}
            className="rounded-full bg-paper px-2.5 py-0.5 text-[12px] font-semibold text-[var(--accent-seal)]"
          >
            改录原声卡
          </button>
        </div>
      )}

      {voiceNotice && (
        <div className="mt-2 mb-1 rounded-[10px] bg-sunken px-3 py-1.5 text-[12px] text-ink-muted">
          {voiceNotice}
        </div>
      )}
    </>
  );
}

export function TearCaptureTemplateStrip({
  visible,
  onSelectTemplate
}: {
  visible: boolean;
  onSelectTemplate: (markdown: string) => void;
}) {
  if (!visible) return null;
  return (
    <div
      style={{
        maskImage: 'linear-gradient(to right, #000 86%, transparent)',
        WebkitMaskImage: 'linear-gradient(to right, #000 86%, transparent)'
      }}
      className="cure-no-scrollbar flex items-center gap-1.5 overflow-x-auto border-t border-[var(--hairline)] py-2 pr-8 pl-4"
    >
      {STARTER_CARD_TEMPLATES.map((tpl) => (
        <button
          key={tpl.id}
          type="button"
          onClick={() => onSelectTemplate(tpl.markdown)}
          className="min-h-[34px] shrink-0 rounded-[8px] border border-[var(--hairline-strong)] bg-sunken/65 px-3 text-[12px] font-medium text-ink-secondary active:bg-paper"
        >
          {tpl.title}
        </button>
      ))}
    </div>
  );
}
