import { useEffect, useRef, useState } from 'react';
import { Check, Copy, RefreshCw, Smartphone, Wifi, X } from 'lucide-react';
import { toast } from 'sonner';
import type { MobileBridgeInfo } from '../../../shared/ipc';
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import { desktopApi } from '../store/api';

export function MobilePairModal({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<MobileBridgeInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [rotating, setRotating] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusTrap({
    open: true,
    containerRef: dialogRef,
    onClose
  });

  const load = async (): Promise<void> => {
    try {
      setInfo(await desktopApi.getMobileBridgeInfo());
    } catch {
      setInfo({ running: false, connectedClients: 0, mobileDistReady: false });
    }
  };

  useEffect(() => {
    void load();
    let timer: number | null = null;
    const start = (): void => {
      if (timer === null && !document.hidden) {
        timer = window.setInterval(() => void load(), 2500);
      }
    };
    const stop = (): void => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = (): void => {
      if (document.hidden) {
        stop();
      } else {
        void load();
        start();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [onClose]);

  const qrDataUrl = info?.qrSvg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(info.qrSvg)}`
    : null;

  const copyUrl = async (target?: string): Promise<void> => {
    const val = target ?? info?.url;
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      setCopied(true);
      toast.success('已复制手机端直连地址');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('复制失败');
    }
  };

  const handleRotate = async (): Promise<void> => {
    setRotating(true);
    try {
      const next = await desktopApi.rotateMobileBridgeToken();
      setInfo(next);
      toast.success('已刷新配对码，旧连接已断开');
    } finally {
      setRotating(false);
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
        aria-label="手机扫码直连"
        className="cure-pop-in w-full max-w-[368px] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--hairline-strong)] bg-elevated shadow-[var(--shadow-modal)]"
      >
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-4 py-3">
          <div className="flex items-center gap-2">
            <Smartphone size={15} strokeWidth={1.65} style={{ color: 'var(--accent-seal)' }} />
            <span className="text-[13.5px] font-semibold text-ink">手机扫码直连</span>
            {info?.running && (
              <span
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium"
                style={{
                  backgroundColor:
                    info.connectedClients > 0 ? 'var(--sem-success-soft)' : 'var(--wash-subtle)',
                  color: info.connectedClients > 0 ? 'var(--sem-success)' : 'var(--ink-muted)'
                }}
              >
                <Wifi size={10.5} strokeWidth={1.65} />
                {info.connectedClients > 0 ? `已连 ${info.connectedClients} 台` : '同一 Wi-Fi'}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted"
          >
            <X size={14} strokeWidth={1.65} />
          </button>
        </div>

        <div className="flex flex-col items-center px-5 py-5">
          {!info ? (
            <div className="py-12 text-[13px] text-ink-muted">正在获取局域网连接…</div>
          ) : !info.running ? (
            <div className="py-8 text-center text-[13px] text-ink-secondary">
              局域网手机桥接未启动，请重启 Cure 桌面端重试。
            </div>
          ) : (
            <>
              <div className="rounded-[16px] bg-white p-3.5 shadow-sm ring-1 ring-black/8">
                {qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt="手机扫码直连二维码"
                    className="block h-[204px] w-[204px]"
                  />
                ) : (
                  <div className="flex h-[204px] w-[204px] items-center justify-center text-[12px] text-neutral-500">
                    二维码生成中…
                  </div>
                )}
              </div>

              <div className="mt-4 w-full">
                <button
                  type="button"
                  onClick={() => void copyUrl()}
                  className="cure-wash flex w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-3 py-2 text-left"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-secondary">
                    {info.url}
                  </span>
                  <span className="shrink-0 text-ink-muted">
                    {copied ? <Check size={13.5} strokeWidth={1.65} style={{ color: 'var(--sem-success)' }} /> : <Copy size={13.5} strokeWidth={1.65} />}
                  </span>
                </button>
              </div>

              {info.urls && info.urls.length > 1 && (
                <div className="mt-2.5 flex w-full flex-wrap items-center gap-1.5">
                  {info.urls.slice(1, 3).map((alt) => {
                    const host = alt.replace(/^http:\/\//, '').split('/')[0];
                    return (
                      <button
                        key={alt}
                        type="button"
                        onClick={() => void copyUrl(alt)}
                        className="cure-wash rounded-full border border-[var(--hairline)] px-2.5 py-0.5 font-mono text-[12px] text-ink-muted"
                      >
                        备用：{host}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="mt-4 flex w-full items-center justify-between border-t border-[var(--hairline)] pt-3">
                <button
                  type="button"
                  disabled={rotating}
                  onClick={() => void handleRotate()}
                  className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] px-2.5 py-1 text-[12px] text-ink-secondary"
                >
                  <RefreshCw size={12.5} strokeWidth={1.65} className={rotating ? 'animate-spin' : ''} />
                  刷新配对码
                </button>
                <span className="text-[12px] text-ink-muted">
                  手机扫码即直连本机数据
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
