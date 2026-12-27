import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ClipboardPaste,
  Download,
  LogOut,
  RefreshCw,
  Wifi
} from 'lucide-react';
import { useMobileStore } from '../../store/mobileStore';
import type { ParsedMobilePairing } from '../../sync/pairingCodec';

export function LanBridgeSyncTab({
  prefill,
  onOpenCodePaste
}: {
  prefill: ParsedMobilePairing | null;
  onOpenCodePaste: () => void;
}) {
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const storedLanUrl = useMobileStore((s) => s.lanServerUrl);
  const storedToken = useMobileStore((s) => s.token);
  const testLanBridge = useMobileStore((s) => s.testLanBridge);
  const connectLanBridge = useMobileStore((s) => s.connectLanBridge);
  const disconnectLanBridge = useMobileStore((s) => s.disconnectLanBridge);
  const cacheAllVaultBlobsOffline = useMobileStore((s) => s.cacheAllVaultBlobsOffline);
  const refreshSnapshot = useMobileStore((s) => s.refreshSnapshot);
  const showBanner = useMobileStore((s) => s.showBanner);

  const [serverUrl, setServerUrl] = useState(storedLanUrl);
  const [token, setToken] = useState(storedToken);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [caching, setCaching] = useState(false);
  const [errText, setErrText] = useState('');

  useEffect(() => {
    if (prefill && prefill.ok && prefill.profile === 'lan-bridge') {
      setServerUrl(prefill.serverUrl);
      setToken(prefill.token);
    }
  }, [prefill]);

  const handleTest = async () => {
    setTesting(true);
    setTestMsg(null);
    setErrText('');
    try {
      const res = await testLanBridge(serverUrl.trim(), token.trim());
      setTestMsg(
        res.ok
          ? {
              ok: true,
              text: `已连通桌面端 · ${res.latencyMs}ms${res.authenticated ? '（配对有效）' : ''}`
            }
          : { ok: false, text: res.error || '无法连接电脑局域网桥接' }
      );
    } finally {
      setTesting(false);
    }
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnecting(true);
    setErrText('');
    try {
      const res = await connectLanBridge({
        serverUrl: serverUrl.trim(),
        token: token.trim()
      });
      if (!res.ok) {
        setErrText(res.error || '配对失败');
      }
    } finally {
      setConnecting(false);
    }
  };

  if (connectionMode === 'lan') {
    return (
      <div className="space-y-3">
        <div
          style={{ backgroundColor: 'var(--surface-paper)' }}
          className="rounded-[16px] border border-[var(--hairline)] p-4"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[15px] font-semibold text-ink">
                <Wifi size={15.5} style={{ color: 'var(--sem-success)' }} />
                <span>Cure 桌面局域网直连</span>
              </div>
              <div className="mt-1 truncate font-mono text-[12px] text-ink-muted">
                {storedLanUrl || (typeof window !== 'undefined' ? window.location.origin : '当前局域网')}
              </div>
            </div>
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium"
              style={{
                backgroundColor: 'var(--sem-success-soft)',
                color: 'var(--sem-success)'
              }}
            >
              <CheckCircle2 size={12} />
              已直连
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => void refreshSnapshot()}
            className="flex min-h-[46px] items-center justify-center gap-1.5 rounded-[14px] bg-[var(--accent-seal)] text-[14px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.98]"
          >
            <RefreshCw size={15} />
            刷新文库
          </button>
          <button
            type="button"
            disabled={caching}
            onClick={async () => {
              setCaching(true);
              try {
                const res = await cacheAllVaultBlobsOffline();
                showBanner({
                  message: `已离线保存 ${res.cached} 个 PDF 与图片到手机`
                });
              } finally {
                setCaching(false);
              }
            }}
            className="flex min-h-[46px] items-center justify-center gap-1.5 rounded-[14px] border border-[var(--hairline-strong)] bg-paper text-[13.5px] font-medium text-ink active:bg-sunken disabled:opacity-50"
          >
            <Download size={14.5} />
            {caching ? '保存中…' : '离线缓存 PDF'}
          </button>
        </div>

        <button
          type="button"
          onClick={() => void disconnectLanBridge()}
          className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-[14px] bg-sunken text-[13.5px] font-medium text-ink-secondary"
        >
          <LogOut size={14.5} />
          断开局域网直连
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void handleConnect(e)} className="space-y-3">
      <button
        type="button"
        onClick={onOpenCodePaste}
        className="flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[14px] border border-[var(--accent-seal)] bg-[var(--accent-seal-soft)] px-4 text-[14px] font-semibold text-[var(--accent-seal)] active:scale-[0.99]"
      >
        <ClipboardPaste size={16} />
        粘贴同步配置码（一键填入地址与密钥）
      </button>

      <div className="flex gap-2">
        <input
          value={serverUrl}
          onChange={(e) => setServerUrl(e.target.value)}
          placeholder="http://192.168.1.5:47821"
          inputMode="url"
          autoCapitalize="none"
          className="min-h-[46px] min-w-0 flex-1 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
        />
        <button
          type="button"
          disabled={testing}
          onClick={() => void handleTest()}
          className="min-h-[46px] shrink-0 rounded-[12px] border border-[var(--hairline-strong)] bg-sunken px-3.5 text-[13.5px] font-medium text-ink-secondary active:bg-paper disabled:opacity-40"
        >
          {testing ? '检测中…' : '测试连接'}
        </button>
      </div>

      {testMsg && (
        <div
          className="cure-tabular rounded-[10px] px-3 py-2 text-[12.5px] font-medium"
          style={{
            backgroundColor: testMsg.ok ? 'var(--sem-success-soft)' : 'var(--sem-danger-soft)',
            color: testMsg.ok ? 'var(--sem-success)' : 'var(--sem-danger)'
          }}
        >
          {testMsg.text}
        </div>
      )}

      <input
        value={token}
        onChange={(e) => setToken(e.target.value)}
        placeholder="桌面端配对码"
        autoCapitalize="none"
        className="min-h-[46px] w-full rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 font-mono text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
      />

      {errText && (
        <div className="rounded-[10px] bg-[var(--sem-danger-soft)] px-3 py-2 text-[12.5px] text-[var(--sem-danger)]">
          {errText}
        </div>
      )}

      <button
        type="submit"
        disabled={connecting}
        className="min-h-[48px] w-full rounded-[14px] bg-[var(--accent-seal)] text-[14.5px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.99] disabled:opacity-50"
      >
        {connecting ? '正在配对直连…' : '连接电脑局域网白板'}
      </button>
    </form>
  );
}
