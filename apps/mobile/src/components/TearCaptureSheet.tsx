import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useDrag } from '@use-gesture/react';
import type { Editor } from '@tiptap/react';
import { X } from 'lucide-react';
import { useMobileStore } from '../store/mobileStore';
import { haptic } from '../utils/haptic';
import { isNativeMobileRuntime } from '../utils/mobileHttp';
import { registerMobileNestedBackHandler } from '../utils/useAndroidBackButton';
import { useViewportProfile } from '../utils/useViewportProfile';
import { useVisualViewportBox } from '../utils/useVisualViewportBox';
import { formatVoiceDuration, useVoiceMemoRecorder } from '../utils/useVoiceMemoRecorder';
import { htmlToMarkdown, markdownToHtml } from '../editor/markdownCodec';
import { MobileInlineAutocomplete } from '../editor/MobileInlineAutocomplete';
import { MobileFormatBar, RichMobileEditor } from '../editor/RichMobileEditor';
import {
  TearCaptureBottomToolbar,
  TearCaptureTemplateStrip,
  TearCaptureVoiceBanners
} from './TearCaptureVoiceAndTemplates';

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
  const { isCompactLandscape } = useViewportProfile();

  const [text, setText] = useState('');
  const [hasLiveDraft, setHasLiveDraft] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [showFormat, setShowFormat] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [flyingOut, setFlyingOut] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [sessionId, setSessionId] = useState(0);
  const vvBox = useVisualViewportBox(open);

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
      setHasLiveDraft(false);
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
    setHasLiveDraft(Boolean(initialMarkdown.trim()));
    setSessionId((n) => n + 1);
  }, [open, initialMarkdown, cancelVoiceMemo]);

  useEffect(() => {
    if (!open || (!recordingMemo && !listening && !showFormat)) return;
    return registerMobileNestedBackHandler(() => {
      if (recordingMemo) {
        cancelVoiceMemo();
        return true;
      }
      if (listening) {
        try {
          recRef.current?.stop();
        } catch {}
        setListening(false);
        return true;
      }
      if (showFormat) {
        setShowFormat(false);
        return true;
      }
      return false;
    });
  }, [open, recordingMemo, listening, showFormat, cancelVoiceMemo]);

  const anchorTitle = attachToId
    ? (() => {
        const p = placements.find((x) => x.id === attachToId);
        return p ? leaves.find((l) => l.id === p.leafId)?.title ?? null : null;
      })()
    : null;

  const getLatestMarkdown = (): string => {
    if (editor && !editor.isDestroyed) {
      const md = htmlToMarkdown(editor.getHTML()).trim();
      if (md) return md;
      return (editor.view?.dom?.textContent ?? '').trim();
    }
    return text.trim();
  };

  const submitFlyUp = async (): Promise<void> => {
    const clean = getLatestMarkdown();
    if (!clean || flyingOut) return;
    if (editor && !editor.isDestroyed && editor.view?.composing) {
      editor.commands.blur();
    }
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
        caption,
        durationSec: memo.durationSec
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
      setDragY(my < 0 && hasContent ? Math.max(-140, my) : my > 0 ? Math.min(180, my) : 0);
      if (last) {
        if (hasContent && (my < -65 || (vy > 0.5 && my < -24))) void submitFlyUp();
        else if (my > 96 || (vy > 0.55 && my > 30)) { setDragY(0); closeCapture(); }
        else setDragY(0);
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
    const list = files ? Array.from(files) : [];
    if (list.length === 0 || uploading) return;
    setUploading(true);
    try {
      const caption = getLatestMarkdown();
      let anySaved = false;
      for (let i = 0; i < list.length; i++) {
        const ok = await uploadFileCard(list[i]!, i === 0 ? caption : '');
        if (ok) anySaved = true;
      }
      if (anySaved) closeCapture();
    } finally {
      setUploading(false);
    }
  };

  const applyTemplate = (markdown: string): void => {
    haptic(8);
    setText(markdown);
    if (editor && !editor.isDestroyed) {
      editor.commands.setContent(markdownToHtml(markdown), { emitUpdate: true });
      editor.commands.focus('end');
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
          style={
            vvBox
              ? { top: vvBox.top, height: vvBox.height, bottom: 'auto' }
              : undefined
          }
          className="fixed inset-0 z-50 flex flex-col justify-end bg-[var(--surface-scrim)] backdrop-blur-[3px]"
          onClick={closeCapture}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={anchorTitle ? `挂为旁注 · ${anchorTitle}` : '新纸卡速记'}
            initial={{ y: '100%', scale: 0.96 }}
            animate={flyingOut ? { y: '-115%', scale: 0.84, opacity: 0 } : { y: dragY, scale: 1, opacity: 1 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 32 }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-paper)' }}
            className="cure-safe-bottom cure-paper-card mx-2.5 mb-2.5 flex max-h-full flex-col overflow-hidden rounded-[22px] md:mx-auto md:w-full md:max-w-[560px]"
          >
            <div
              {...bindFlick()}
              style={{ touchAction: 'none' }}
              className={`flex items-center justify-between border-b border-dashed border-[var(--hairline-strong)] px-4 ${
                isCompactLandscape ? 'py-1.5' : 'py-2'
              }`}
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
                className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-muted"
              >
                <X size={15} />
              </button>
            </div>

            <div
              className={`cure-no-scrollbar relative min-h-0 flex-1 overflow-y-auto px-4 pt-2.5 pb-2 ${
                isCompactLandscape ? 'max-h-[145px]' : 'max-h-[240px]'
              }`}
            >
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
                onChangeMarkdown={(md) => {
                  setText(md);
                  setHasLiveDraft(Boolean(md.trim()));
                }}
                onLiveDraftPresence={setHasLiveDraft}
                onEditorReady={setEditor}
              />

              <TearCaptureVoiceBanners
                recordingMemo={recordingMemo}
                elapsedSec={elapsedSec}
                uploading={uploading}
                listening={listening}
                voiceNotice={voiceNotice}
                onCancelMemo={cancelVoiceMemo}
                onSaveMemo={() => void handleSaveVoiceMemo()}
                onSwitchToRawMemo={() => {
                  try {
                    recRef.current?.stop();
                  } catch {}
                  setListening(false);
                  void beginOfflineVoiceMemo();
                }}
              />
            </div>

            <TearCaptureTemplateStrip
              visible={!hasLiveDraft && !text.trim() && !recordingMemo && !listening && !isCompactLandscape}
              onSelectTemplate={applyTemplate}
            />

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

            <TearCaptureBottomToolbar
              isCompactLandscape={isCompactLandscape}
              uploading={uploading}
              recordingMemo={recordingMemo}
              listening={listening}
              showFormat={showFormat}
              canSubmit={Boolean((hasLiveDraft || text.trim()) && !flyingOut && !uploading && !recordingMemo)}
              isAside={Boolean(attachToId)}
              onPickCamera={() => cameraInputRef.current?.click()}
              onPickFile={() => fileInputRef.current?.click()}
              onPasteLink={() => void handlePasteLink()}
              onToggleVoice={toggleVoice}
              onToggleFormat={() => {
                haptic(6);
                setShowFormat((v) => !v);
              }}
              onSubmit={() => void submitFlyUp()}
            />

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
              multiple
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
