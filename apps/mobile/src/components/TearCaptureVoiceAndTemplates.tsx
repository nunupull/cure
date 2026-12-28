import {
  ArrowUp,
  Camera,
  Check,
  Link2,
  Mic,
  MicOff,
  Paperclip,
  Sparkles,
  Type
} from 'lucide-react';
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
              className="min-h-[44px] rounded-full bg-paper px-3 text-[12px] font-medium text-ink-secondary"
            >
              取消
            </button>
            <button
              type="button"
              disabled={uploading}
              onClick={onSaveMemo}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-full bg-[var(--accent-seal)] px-3.5 text-[12px] font-semibold text-[var(--ink-on-seal)]"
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
            className="min-h-[44px] rounded-full bg-paper px-3 text-[12px] font-semibold text-[var(--accent-seal)]"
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
          className="min-h-[44px] shrink-0 rounded-[8px] border border-[var(--hairline-strong)] bg-sunken/65 px-3 text-[12px] font-medium text-ink-secondary active:bg-paper"
        >
          {tpl.title}
        </button>
      ))}
    </div>
  );
}

export function TearCaptureBottomToolbar({
  isCompactLandscape,
  uploading,
  recordingMemo,
  listening,
  showFormat,
  canSubmit,
  isAside,
  onPickCamera,
  onPickFile,
  onPasteLink,
  onToggleVoice,
  onToggleFormat,
  onSubmit
}: {
  isCompactLandscape: boolean;
  uploading: boolean;
  recordingMemo: boolean;
  listening: boolean;
  showFormat: boolean;
  canSubmit: boolean;
  isAside: boolean;
  onPickCamera: () => void;
  onPickFile: () => void;
  onPasteLink: () => void;
  onToggleVoice: () => void;
  onToggleFormat: () => void;
  onSubmit: () => void;
}) {
  const keepFocus = (e: React.PointerEvent | React.MouseEvent) => {
    e.preventDefault();
  };

  return (
    <div
      style={{ backgroundColor: 'var(--surface-shell)' }}
      className={`flex items-center justify-between border-t border-[var(--hairline)] px-3 ${
        isCompactLandscape ? 'py-1.5' : 'py-2'
      }`}
    >
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          aria-label="拍照入板"
          disabled={uploading}
          onClick={onPickCamera}
          className="flex h-11 w-11 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
        >
          <Camera size={18} />
        </button>
        <button
          type="button"
          aria-label="上传图片或文件"
          disabled={uploading}
          onClick={onPickFile}
          className="flex h-11 w-11 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
        >
          <Paperclip size={18} />
        </button>
        <button
          type="button"
          aria-label="粘贴链接"
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={onPasteLink}
          className="flex h-11 w-11 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
        >
          <Link2 size={18} />
        </button>
        <button
          type="button"
          aria-label={
            recordingMemo ? '完成并保存语音卡' : listening ? '停止语音输入' : '录制语音速记'
          }
          onClick={onToggleVoice}
          className="flex h-11 w-11 items-center justify-center rounded-full transition-colors"
          style={{
            backgroundColor:
              listening || recordingMemo ? 'var(--accent-seal-soft)' : 'transparent',
            color:
              listening || recordingMemo ? 'var(--accent-seal)' : 'var(--ink-secondary)'
          }}
        >
          {listening || recordingMemo ? <MicOff size={18} /> : <Mic size={18} />}
        </button>
        <button
          type="button"
          aria-label="格式样式"
          aria-pressed={showFormat}
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={onToggleFormat}
          className="flex h-11 w-11 items-center justify-center rounded-full transition-colors"
          style={{
            backgroundColor: showFormat ? 'var(--accent-seal-soft)' : 'transparent',
            color: showFormat ? 'var(--accent-seal)' : 'var(--ink-secondary)'
          }}
        >
          <Type size={17} />
        </button>
      </div>

      <button
        type="button"
        disabled={!canSubmit}
        onPointerDown={keepFocus}
        onMouseDown={keepFocus}
        onClick={onSubmit}
        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-[var(--accent-seal)] px-4 py-2 text-[13.5px] font-semibold text-[var(--ink-on-seal)] shadow-sm active:scale-95 disabled:opacity-35"
      >
        {uploading ? (
          <span>保存中…</span>
        ) : (
          <>
            <Sparkles size={13.5} />
            <span>{isAside ? '挂入旁注' : '甩入白板'}</span>
            <ArrowUp size={14} />
          </>
        )}
      </button>
    </div>
  );
}
