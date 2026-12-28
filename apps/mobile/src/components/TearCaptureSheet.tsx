import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useDrag } from '@use-gesture/react';
import type { Editor } from '@tiptap/react';
import {
  ArrowUp,
  Camera,
  Check,
  Link2,
  Mic,
  MicOff,
  Paperclip,
  Sparkles,
  Type,
  X
} from 'lucide-react';
import { useMobileStore } from '../store/mobileStore';
import { haptic } from '../utils/haptic';
import { isNativeMobileRuntime } from '../utils/mobileHttp';
import { formatVoiceDuration, useVoiceMemoRecorder } from '../utils/useVoiceMemoRecorder';
import { htmlToMarkdown } from '../editor/markdownCodec';
import { MobileInlineAutocomplete } from '../editor/MobileInlineAutocomplete';
import { MobileFormatBar, RichMobileEditor } from '../editor/RichMobileEditor';

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export function TearCaptureSheet() {
  const open = useMobileStore((s) => s.captureOpen);
  const attachToId = useMobileStore((s) => s.captureAttachPlacementId);
  const initialMarkdown = useMobileStore((s) => s.captureInitialMarkdown);
  const closeCapture = useMobileStore((s) => s.closeCapture);
  const captureCard = useMobileStore((s) => s.captureCard);
  const uploadFileCard = useMobileStore((s) => s.uploadFileCard);
  const uploadBinaryCard = useMobileStore((s) => s.uploadBinaryCard);
  const placements = useMobileStore((s) => s.placements);
  const leaves = useMobileStore((s) => s.leaves);

  const [text, setText] = useState('');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [showFormat, setShowFormat] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [flyingOut, setFlyingOut] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [sessionId, setSessionId] = useState(0);

  const {
    recording: recordingMemo,
    elapsedSec,
    startVoiceMemo,
    stopAndCollectVoiceMemo,
    cancelVoiceMemo
  } = useVoiceMemoRecorder();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const voicePrefixRef = useRef<string>('');

  useEffect(() => {
    if (!open) {
      setText('');
      setShowFormat(false);
      setDragY(0);
      setFlyingOut(false);
      setVoiceNotice(null);
      if (recRef.current) {
        try {
          recRef.current.stop();
        } catch {}
        recRef.current = null;
      }
      setListening(false);
      cancelVoiceMemo();
      return;
    }
    setText(initialMarkdown);
    setSessionId((n) => n + 1);
  }, [open, initialMarkdown, cancelVoiceMemo]);

  const anchorTitle = attachToId
    ? (() => {
        const p = placements.find((x) => x.id === attachToId);
        return p ? leaves.find((l) => l.id === p.leafId)?.title ?? null : null;
      })()
    : null;

  const getLatestMarkdown = (): string => {
    if (editor && !editor.isDestroyed) return htmlToMarkdown(editor.getHTML()).trim();
    return text.trim();
  };

  const submitFlyUp = async (): Promise<void> => {
    const clean = getLatestMarkdown();
    if (!clean || flyingOut) return;
    haptic(12);
    setFlyingOut(true);
    const ok = await captureCard({
      contentMd: clean,
      attachToPlacementId: attachToId
    });
    window.setTimeout(() => {
      setFlyingOut(false);
      if (ok) closeCapture();
    }, 200);
  };

  const handleSaveVoiceMemo = async (): Promise<void> => {
    if (uploading) return;
    haptic(12);
    setUploading(true);
    try {
      const memo = await stopAndCollectVoiceMemo();
      if (!memo) {
        setVoiceNotice('录音时长过短或未采集到音频');
        return;
      }
      const caption = getLatestMarkdown() || `语音速记（${formatVoiceDuration(memo.durationSec)}）`;
      const ok = await uploadBinaryCard({
        bytes: memo.bytes,
        filename: memo.filename,
        mime: memo.mime,
        caption
      });
      if (ok) closeCapture();
    } finally {
      setUploading(false);
    }
  };

  const beginOfflineVoiceMemo = async (): Promise<void> => {
    setVoiceNotice(null);
    haptic(10);
    const res = await startVoiceMemo();
    if (!res.ok) {
      setVoiceNotice(res.error || '无法启动录音，请检查麦克风权限');
    }
  };

  const bindFlick = useDrag(
    ({ movement: [, my], velocity: [, vy], last }) => {
      const hasContent = Boolean(getLatestMarkdown());
      if (my < 0 && hasContent) {
        setDragY(Math.max(-140, my));
      } else if (my > 0) {
        setDragY(Math.min(180, my));
      } else {
        setDragY(0);
      }
      if (last) {
        if (hasContent && (my < -65 || (vy > 0.5 && my < -24))) {
          void submitFlyUp();
        } else if (my > 96 || (vy > 0.55 && my > 30)) {
          setDragY(0);
          closeCapture();
        } else {
          setDragY(0);
        }
      }
    },
    { axis: 'y', filterTaps: true }
  );

  const toggleVoice = (): void => {
    if (recordingMemo) {
      void handleSaveVoiceMemo();
      return;
    }
    if (listening) {
      try {
        recRef.current?.stop();
      } catch {}
      setListening(false);
      return;
    }
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (isNativeMobileRuntime() || !Ctor) {
      void beginOfflineVoiceMemo();
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = true;
      voicePrefixRef.current = editor && !editor.isDestroyed ? editor.getHTML() : '';
      rec.onresult = (ev) => {
        let spoken = '';
        for (let i = 0; i < ev.results.length; i++) {
          spoken += ev.results[i]?.[0]?.transcript ?? '';
        }
        const cleanSpoken = spoken.trim();
        if (editor && !editor.isDestroyed) {
          const escaped = cleanSpoken
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;');
          const prefix = voicePrefixRef.current === '<p></p>' ? '' : voicePrefixRef.current;
          editor.commands.setContent(`${prefix}<p>${escaped}</p>`, { emitUpdate: true });
        } else {
          setText(cleanSpoken);
        }
      };
      rec.onerror = () => {
        setListening(false);
        void beginOfflineVoiceMemo();
      };
      rec.onend = () => setListening(false);
      recRef.current = rec;
      setVoiceNotice(null);
      setListening(true);
      haptic(10);
      rec.start();
    } catch {
      setListening(false);
      void beginOfflineVoiceMemo();
    }
  };

  const handleFileChange = async (files: FileList | null): Promise<void> => {
    const file = files?.[0];
    if (!file || uploading) return;
    setUploading(true);
    try {
      const ok = await uploadFileCard(file, getLatestMarkdown());
      if (ok) closeCapture();
    } finally {
      setUploading(false);
    }
  };

  const handlePasteLink = async (): Promise<void> => {
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      if (clip) {
        if (editor && !editor.isDestroyed) editor.chain().focus().insertContent(clip).run();
        else setText((prev) => (prev ? `${prev}\n${clip}` : clip));
      }
    } catch {
      setVoiceNotice('请直接在输入框中长按粘贴链接');
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-50 flex flex-col justify-end bg-[var(--surface-scrim)] backdrop-blur-[3px]"
          onClick={closeCapture}
        >
          <motion.div
            initial={{ y: '100%', scale: 0.96 }}
            animate={flyingOut ? { y: '-115%', scale: 0.84, opacity: 0 } : { y: dragY, scale: 1, opacity: 1 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 32 }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-paper)' }}
            className="cure-safe-bottom cure-paper-card mx-2.5 mb-2.5 flex flex-col overflow-hidden rounded-[22px]"
          >
            <div
              {...bindFlick()}
              style={{ touchAction: 'none' }}
              className="flex items-center justify-between border-b border-dashed border-[var(--hairline-strong)] px-4 py-3"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: 'var(--accent-seal)' }}
                />
                <span className="truncate text-[13px] font-semibold text-ink-secondary">
                  {anchorTitle ? `挂为旁注 · ${anchorTitle}` : '新纸卡 · 写完上甩自动归位'}
                </span>
              </div>
              <button
                type="button"
                aria-label="收起"
                onClick={closeCapture}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-sunken text-ink-muted"
              >
                <X size={15} />
              </button>
            </div>

            <div className="cure-no-scrollbar relative max-h-[240px] overflow-y-auto px-4 pt-3 pb-2">
              <RichMobileEditor
                initialMarkdown={initialMarkdown}
                resetKey={`capture-${sessionId}`}
                compact
                autoFocus
                placeholder={
                  anchorTitle
                    ? '直接写批注、出处或灵感…'
                    : '直接写想法、粘贴链接，或点话筒录语音速记…'
                }
                onChangeMarkdown={setText}
                onEditorReady={setEditor}
              />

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
                      onClick={cancelVoiceMemo}
                      className="min-h-[34px] rounded-full bg-paper px-2.5 text-[12px] font-medium text-ink-secondary"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={uploading}
                      onClick={() => void handleSaveVoiceMemo()}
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
                    onClick={() => {
                      try {
                        recRef.current?.stop();
                      } catch {}
                      setListening(false);
                      void beginOfflineVoiceMemo();
                    }}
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
            </div>

            {!showFormat && (
              <MobileInlineAutocomplete editor={editor} leaves={leaves} />
            )}

            <AnimatePresence>
              {showFormat && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.15 }}
                  className="overflow-hidden"
                >
                  <MobileFormatBar editor={editor} leaves={leaves} compact />
                </motion.div>
              )}
            </AnimatePresence>

            <div
              style={{ backgroundColor: 'var(--surface-shell)' }}
              className="flex items-center justify-between border-t border-[var(--hairline)] px-3 py-2.5"
            >
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="拍照入板"
                  disabled={uploading}
                  onClick={() => cameraInputRef.current?.click()}
                  className="flex h-10 w-10 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
                >
                  <Camera size={18} />
                </button>
                <button
                  type="button"
                  aria-label="上传图片或文件"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-10 w-10 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
                >
                  <Paperclip size={18} />
                </button>
                <button
                  type="button"
                  aria-label="粘贴链接"
                  onClick={() => void handlePasteLink()}
                  className="flex h-10 w-10 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
                >
                  <Link2 size={18} />
                </button>
                <button
                  type="button"
                  aria-label={
                    recordingMemo ? '完成并保存语音卡' : listening ? '停止语音输入' : '录制语音速记'
                  }
                  onClick={toggleVoice}
                  className="flex h-10 w-10 items-center justify-center rounded-full transition-colors"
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
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    haptic(6);
                    setShowFormat((v) => !v);
                  }}
                  className="flex h-10 w-10 items-center justify-center rounded-full transition-colors"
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
                disabled={!text.trim() || flyingOut || uploading || recordingMemo}
                onClick={() => void submitFlyUp()}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-full bg-[var(--accent-seal)] px-4 py-2 text-[13.5px] font-semibold text-[var(--ink-on-seal)] shadow-sm active:scale-95 disabled:opacity-35"
              >
                {uploading ? (
                  <span>保存中…</span>
                ) : (
                  <>
                    <Sparkles size={13.5} />
                    <span>{attachToId ? '挂入旁注' : '甩入白板'}</span>
                    <ArrowUp size={14} />
                  </>
                )}
              </button>
            </div>

            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                void handleFileChange(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                void handleFileChange(e.target.files);
                e.target.value = '';
              }}
            />
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
