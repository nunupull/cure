import { useEffect, useState } from 'react';
import { Check, ClipboardPaste, Copy, QrCode, RefreshCw, Smartphone, Wifi } from 'lucide-react';
import QRCode from 'qrcode';
import { toast } from 'sonner';
import {
  encodeSyncPairingBundle,
  type SyncPairingBundle,
  type SyncPairingProfile
} from '@cure/sync-protocol';
import type { MobileBridgeInfo } from '../../../../shared/ipc';
import { desktopApi, isElectronEnv } from '../../store/api';
import { syncController } from '../../store/syncClient';

export function SyncPairingQrBox({
  profile,
  canIncludeSecrets
}: {
  profile: SyncPairingProfile;
  canIncludeSecrets: boolean;
}) {
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [pairingUri, setPairingUri] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    try {
      const uri = encodeSyncPairingBundle(profile, {
        includeSecrets: canIncludeSecrets && includeSecrets,
        deviceLabel: 'Cure Desktop'
      });
      setPairingUri(uri);
      void QRCode.toString(uri, { type: 'svg', margin: 1, width: 184 })
        .then((svg) => {
          if (!cancelled) {
            setQrDataUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
          }
        })
        .catch(() => {
          if (!cancelled) setQrDataUrl(null);
        });
    } catch {
      setPairingUri('');
      setQrDataUrl(null);
    }
    return () => {
      cancelled = true;
    };
  }, [profile, includeSecrets, canIncludeSecrets]);

  const handleCopy = async (): Promise<void> => {
    if (!pairingUri) return;
    try {
      await navigator.clipboard.writeText(pairingUri);
      setCopied(true);
      toast.success('已复制手机配对码');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('复制失败，请手动复制文本');
    }
  };

  if (!pairingUri) {
    return (
      <div className="rounded-[var(--radius-xs)] bg-paper px-3 py-2 text-[12px] text-ink-secondary">
        请先填写有效的服务地址后再生成配对码。
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper p-3 text-[12px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-ink">
          <QrCode size={13} strokeWidth={1.65} className="text-[var(--accent-seal)]" />
          手机扫码或粘贴配对码一步接入
        </span>
        {canIncludeSecrets && (
          <label className="flex cursor-pointer items-center gap-1.5 text-[12px] text-ink-secondary">
            <input
              type="checkbox"
              checked={includeSecrets}
              onChange={(e) => setIncludeSecrets(e.target.checked)}
              className="accent-[var(--accent-seal)]"
            />
            包含登录凭据与口令（仅限本人设备配对）
          </label>
        )}
      </div>

      <div className="flex flex-col items-center gap-3 sm:flex-row">
        <div className="shrink-0 rounded-[12px] bg-white p-2.5 ring-1 ring-black/10">
          {qrDataUrl ? (
            <img src={qrDataUrl} alt="手机同步配对二维码" className="block h-[164px] w-[164px]" />
          ) : (
            <div className="flex h-[164px] w-[164px] items-center justify-center text-[12px] text-neutral-600">
              正在生成二维码…
            </div>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-2 self-stretch justify-between">
          <div className="rounded-[var(--radius-xs)] bg-sunken/70 p-2 font-mono text-[12px] break-all text-ink-secondary max-h-[112px] overflow-y-auto">
            {pairingUri}
          </div>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="cure-wash inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12px] font-medium text-ink"
          >
            {copied ? (
              <Check size={13} strokeWidth={1.65} style={{ color: 'var(--sem-success)' }} />
            ) : (
              <Copy size={13} strokeWidth={1.65} />
            )}
            复制 cure-sync:// 配对码
          </button>
        </div>
      </div>
    </div>
  );
}

export function ImportPairingCodeBar({
  onApplyBundle
}: {
  onApplyBundle: (bundle: SyncPairingBundle) => void;
}) {
  const [rawCode, setRawCode] = useState('');

  const handleApply = (): void => {
    try {
      const parsed = syncController.decodePairingUri(rawCode);
      onApplyBundle(parsed);
      setRawCode('');
      toast.success('已解析并填入同步配置');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '配对码解析失败');
    }
  };

  return (
    <div className="flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5">
      <ClipboardPaste size={13.5} strokeWidth={1.65} className="shrink-0 text-ink-muted" />
      <input
        value={rawCode}
        onChange={(e) => setRawCode(e.target.value)}
        placeholder="粘贴 cure-sync://v1/... 配对码快速填入"
        className="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-ink outline-none"
      />
      <button
        type="button"
        disabled={!rawCode.trim()}
        onClick={handleApply}
        className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2.5 py-1 text-[12px] font-medium text-ink disabled:opacity-45"
      >
        填入配置
      </button>
    </div>
  );
}

export function LanMobileBridgeSection({ open }: { open: boolean }) {
  const [info, setInfo] = useState<MobileBridgeInfo | null>(null);
  const [qrExpanded, setQrExpanded] = useState(false);
  const [rotating, setRotating] = useState(false);

  const load = async (): Promise<void> => {
    if (!isElectronEnv) return;
    try {
      setInfo(await desktopApi.getMobileBridgeInfo());
    } catch {
      setInfo({ running: false, connectedClients: 0, mobileDistReady: false });
    }
  };

  useEffect(() => {
    if (!open || !isElectronEnv) return;
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [open]);

  if (!isElectronEnv) return null;

  const qrDataUrl = info?.qrSvg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(info.qrSvg)}`
    : null;

  const copyText = async (val: string | undefined, label: string): Promise<void> => {
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      toast.success(`已复制${label}`);
    } catch {
      toast.error('复制失败');
    }
  };

  const copyLanPairingCode = async (): Promise<void> => {
    if (!info?.url) return;
    try {
      const u = new URL(info.url);
      const token = u.searchParams.get('pair') ?? u.searchParams.get('token') ?? undefined;
      const uri = encodeSyncPairingBundle(
        {
          kind: 'lan-bridge',
          url: info.url,
          urls: info.urls,
          port: info.port,
          ...(token ? { token } : {})
        },
        { includeSecrets: true, deviceLabel: 'Cure Desktop LAN' }
      );
      await navigator.clipboard.writeText(uri);
      toast.success('已复制局域网手机配对码');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '生成配对码失败');
    }
  };

  const handleRotate = async (): Promise<void> => {
    setRotating(true);
    try {
      const next = await desktopApi.rotateMobileBridgeToken();
      setInfo(next);
      toast.success('已刷新局域网配对令牌，旧连接已断开');
    } finally {
      setRotating(false);
    }
  };

  return (
    <section>
      <h3 className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold tracking-wider text-ink-muted uppercase">
        <Smartphone size={13.5} strokeWidth={1.65} />
        局域网手机扫码直连（同一 Wi-Fi 免服务器）
      </h3>
      <div className="rounded-[var(--radius-md)] bg-sunken/70 p-3 text-[12.5px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className="cure-tabular inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium"
              style={{
                backgroundColor: info?.running
                  ? info.connectedClients > 0
                    ? 'var(--sem-success-soft)'
                    : 'var(--surface-paper)'
                  : 'var(--sem-danger-soft)',
                color: info?.running
                  ? info.connectedClients > 0
                    ? 'var(--sem-success)'
                    : 'var(--ink-primary)'
                  : 'var(--sem-danger)'
              }}
            >
              <Wifi size={11.5} strokeWidth={1.65} />
              {!info
                ? '检测中…'
                : !info.running
                  ? '未启动'
                  : info.connectedClients > 0
                    ? `运行中 · 已连 ${info.connectedClients} 台手机`
                    : `运行中 · 端口 ${info.port ?? ''}`}
            </span>
          </div>

          {info?.running && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setQrExpanded((v) => !v)}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] font-medium text-ink"
              >
                <QrCode size={12.5} strokeWidth={1.65} />
                {qrExpanded ? '收起二维码' : '显示扫码二维码'}
              </button>
              <button
                type="button"
                onClick={() => void copyLanPairingCode()}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] text-ink"
              >
                <Copy size={12} strokeWidth={1.65} />
                复制配对码
              </button>
              <button
                type="button"
                disabled={rotating}
                onClick={() => void handleRotate()}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink-secondary"
              >
                <RefreshCw size={12} strokeWidth={1.65} className={rotating ? 'animate-spin' : ''} />
                刷新令牌
              </button>
            </div>
          )}
        </div>

        {info?.running && info.url && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-paper px-2.5 py-1.5">
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-secondary">
              {info.url}
            </span>
            <button
              type="button"
              onClick={() => void copyText(info.url, '局域网直连地址')}
              className="cure-wash shrink-0 rounded px-2 py-0.5 text-[12px] text-ink"
            >
              复制地址
            </button>
          </div>
        )}

        {qrExpanded && info?.running && (
          <div className="mt-2.5 flex flex-col items-center gap-2 rounded-[var(--radius-xs)] bg-paper p-3">
            {qrDataUrl && (
              <div className="rounded-[12px] bg-white p-2.5 ring-1 ring-black/10">
                <img src={qrDataUrl} alt="局域网手机直连二维码" className="block h-[176px] w-[176px]" />
              </div>
            )}
            {info.urls && info.urls.length > 1 && (
              <div className="flex flex-wrap justify-center gap-1.5">
                {info.urls.slice(1, 4).map((alt) => {
                  const host = alt.replace(/^http:\/\//, '').split('/')[0];
                  return (
                    <button
                      key={alt}
                      type="button"
                      onClick={() => void copyText(alt, '备用局域网地址')}
                      className="cure-wash rounded-full border border-[var(--hairline)] px-2.5 py-0.5 font-mono text-[12px] text-ink-secondary"
                    >
                      备用网卡：{host}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
