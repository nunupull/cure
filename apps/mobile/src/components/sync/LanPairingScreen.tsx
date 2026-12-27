import { useState } from 'react';
import { ClipboardPaste } from 'lucide-react';
import { useMobileStore } from '../../store/mobileStore';
import { CureLogo } from '../CureLogo';

export function LanPairingScreen() {
  const lanServerUrl = useMobileStore((s) => s.lanServerUrl);
  const pairWithToken = useMobileStore((s) => s.pairWithToken);
  const applyPairingCode = useMobileStore((s) => s.applyPairingCode);
  const enterDemoMode = useMobileStore((s) => s.enterDemoMode);

  const [manualUrl, setManualUrl] = useState(lanServerUrl);
  const [manualToken, setManualToken] = useState('');
  const [pairError, setPairError] = useState('');

  const handlePasteBundle = async () => {
    setPairError('');
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) {
        setPairError('剪贴板为空，请先在电脑端复制同步配置码');
        return;
      }
      const res = await applyPairingCode(clip);
      if (!res.ok) {
        setPairError(res.error || '配置码无效');
      }
    } catch {
      setPairError('请直接在下方输入框长按粘贴配置码或配对密钥');
    }
  };

  return (
    <div className="cure-mobile-surface cure-safe-top cure-safe-bottom flex h-full w-full flex-col items-center justify-center px-6">
      <div className="cure-paper-card w-full max-w-[360px] rounded-[22px] p-6 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-[14px] bg-sunken ring-1 ring-[var(--hairline)]">
          <CureLogo size={26} />
        </div>
        <h1 className="mt-4 text-[18px] font-semibold text-ink">连接 Cure 桌面端</h1>

        <button
          type="button"
          onClick={() => void handlePasteBundle()}
          className="mt-4 flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[12px] border border-[var(--accent-seal)] bg-[var(--accent-seal-soft)] px-3 text-[13.5px] font-semibold text-[var(--accent-seal)]"
        >
          <ClipboardPaste size={15.5} />
          粘贴同步配置码一键连接
        </button>

        <form
          className="mt-3.5 space-y-2.5"
          onSubmit={async (e) => {
            e.preventDefault();
            setPairError('');
            if (/cure-sync:\/\/v1\//i.test(manualToken) || /^https?:\/\//i.test(manualToken)) {
              const res = await applyPairingCode(manualToken);
              if (!res.ok) setPairError(res.error || '配对失败');
              return;
            }
            const ok = await pairWithToken(manualToken, manualUrl);
            if (!ok) setPairError('配对码无效或已过期，请从桌面端重新复制');
          }}
        >
          <input
            value={manualUrl}
            onChange={(e) => setManualUrl(e.target.value)}
            placeholder="电脑局域网地址（如 http://192.168.1.5:47821）"
            inputMode="url"
            autoCapitalize="none"
            className="min-h-[46px] w-full rounded-[12px] border border-[var(--hairline-strong)] bg-sunken px-3.5 text-[13.5px] text-ink focus:border-[var(--accent-seal)] focus:outline-none"
          />
          <input
            value={manualToken}
            onChange={(e) => setManualToken(e.target.value)}
            placeholder="输入配对码或配置码…"
            autoCapitalize="none"
            className="min-h-[46px] w-full rounded-[12px] border border-[var(--hairline-strong)] bg-sunken px-3.5 text-[14px] text-ink focus:border-[var(--accent-seal)] focus:outline-none"
          />
          {pairError && <div className="text-[12.5px] text-[var(--sem-danger)]">{pairError}</div>}
          <button
            type="submit"
            className="min-h-[46px] w-full rounded-[12px] bg-[var(--accent-seal)] text-[14px] font-semibold text-[var(--ink-on-seal)]"
          >
            确认配对
          </button>
        </form>
        <button
          type="button"
          onClick={enterDemoMode}
          className="mt-3 min-h-[40px] px-3 text-[13px] text-ink-muted underline underline-offset-4"
        >
          先以离线本地模式打开
        </button>
      </div>
    </div>
  );
}
