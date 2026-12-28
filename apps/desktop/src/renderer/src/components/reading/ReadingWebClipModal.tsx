import { useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import type { ClippedArticlePayload } from '../../../../shared/ipc';
import { useDialogFocusTrap } from '../../hooks/useDialogFocusTrap';
import { desktopApi, isElectronEnv } from '../../store/api';

export function ReadingWebClipModal({
  open,
  onClose,
  onClipped
}: {
  open: boolean;
  onClose: () => void;
  onClipped: (clipped: ClippedArticlePayload) => void;
}) {
  const [clipTab, setClipTab] = useState<'url' | 'html'>(isElectronEnv ? 'url' : 'html');
  const [clipUrl, setClipUrl] = useState('');
  const [clipHtml, setClipHtml] = useState('');
  const [clipBusy, setClipBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  useDialogFocusTrap({
    open,
    containerRef: dialogRef,
    onClose,
    initialFocusRef: urlInputRef
  });

  if (!open) return null;

  const handleSubmit = async (): Promise<void> => {
    setClipBusy(true);
    try {
      const clipped =
        clipTab === 'url'
          ? await desktopApi.clipWebUrl(clipUrl)
          : await desktopApi.clipWebHtml(
              clipHtml.trim().startsWith('<')
                ? clipHtml
                : `<article><p>${clipHtml.replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br/>')}</p></article>`,
              clipUrl.trim() || 'https://offline.local/'
            );
      onClipped(clipped);
      setClipUrl('');
      setClipHtml('');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '剪藏失败');
    } finally {
      setClipBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      style={{ zIndex: 'var(--z-modal)' }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cure-clip-title"
        className="cure-elevated cure-pop-in w-full max-w-lg overflow-hidden rounded-[var(--radius-lg)]"
      >
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-5 py-3">
          <h2 id="cure-clip-title" className="text-[14.5px] font-semibold text-ink">
            离线剪藏网页文章
          </h2>
          <button
            type="button"
            aria-label="关闭剪藏弹窗"
            onClick={onClose}
            className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-muted"
          >
            <X size={15} strokeWidth={1.65} />
          </button>
        </div>

        <div className="flex flex-col gap-3 p-5 text-[13px]">
          <div className="flex items-center gap-0.5 rounded-[var(--radius-sm)] bg-sunken p-[3px] text-[12px]">
            <button
              type="button"
              aria-pressed={clipTab === 'url'}
              onClick={() => setClipTab('url')}
              className="flex-1 rounded-[5px] py-1 font-medium"
              style={{
                backgroundColor: clipTab === 'url' ? 'var(--surface-paper)' : 'transparent',
                color: clipTab === 'url' ? 'var(--ink-primary)' : 'var(--ink-muted)'
              }}
            >
              从 URL 抓取（桌面端）
            </button>
            <button
              type="button"
              aria-pressed={clipTab === 'html'}
              onClick={() => setClipTab('html')}
              className="flex-1 rounded-[5px] py-1 font-medium"
              style={{
                backgroundColor: clipTab === 'html' ? 'var(--surface-paper)' : 'transparent',
                color: clipTab === 'html' ? 'var(--ink-primary)' : 'var(--ink-muted)'
              }}
            >
              粘贴 HTML / 正文（全平台离线）
            </button>
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-ink-secondary">
              {clipTab === 'url' ? '网页链接（支持公网 http/https 网址）' : '来源网址（可选，用于记录出处）'}
            </span>
            <input
              ref={urlInputRef}
              value={clipUrl}
              onChange={(e) => setClipUrl(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  clipTab === 'url' &&
                  !e.nativeEvent.isComposing &&
                  clipUrl.trim() &&
                  !clipBusy
                ) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              placeholder="https://example.com/article"
              className="rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-3 py-1.5 text-[13px] text-ink"
            />
          </label>

          {clipTab === 'html' && (
            <label className="flex flex-col gap-1">
              <span className="text-[12px] text-ink-secondary">
                粘贴网页源码（自动提取正文）或纯文本
              </span>
              <textarea
                rows={7}
                value={clipHtml}
                onChange={(e) => setClipHtml(e.target.value)}
                placeholder="<article><h1>文章标题</h1><p>正文内容…</p></article>"
                className="rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper p-3 font-mono text-[12px] text-ink"
              />
            </label>
          )}

          <div className="mt-1 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="cure-wash rounded-[var(--radius-sm)] px-3.5 py-1.5 text-[12.5px] text-ink-secondary"
            >
              取消
            </button>
            <button
              type="button"
              disabled={clipBusy || (clipTab === 'url' ? !clipUrl.trim() : !clipHtml.trim())}
              onClick={() => void handleSubmit()}
              className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-45"
            >
              {clipBusy && <Loader2 size={13} strokeWidth={1.65} className="animate-spin" />}
              {clipBusy ? '正在提取…' : '保存到书摘'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
