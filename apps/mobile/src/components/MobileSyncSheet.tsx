import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ClipboardPaste, Cloud, FolderSync, HardDrive, Wifi, X } from 'lucide-react';
import { useMobileStore, type MobileSyncTab } from '../store/mobileStore';
import type { ParsedMobilePairing } from '../sync/pairingCodec';
import { registerMobileNestedBackHandler } from '../utils/useAndroidBackButton';
import { CloudServerSyncTab } from './sync/CloudServerSyncTab';
import { WebDavSyncTab } from './sync/WebDavSyncTab';
import { S3SyncTab } from './sync/S3SyncTab';
import { LanBridgeSyncTab } from './sync/LanBridgeSyncTab';

const SYNC_TABS: Array<{ id: MobileSyncTab; label: string; icon: typeof Cloud }> = [
  { id: 'cloud', label: '同步服务', icon: Cloud },
  { id: 'webdav', label: 'WebDAV', icon: FolderSync },
  { id: 's3', label: 'S3', icon: HardDrive },
  { id: 'lan', label: '局域网', icon: Wifi }
];

export function MobileSyncSheet() {
  const open = useMobileStore((s) => s.syncSettingsOpen);
  const setOpen = useMobileStore((s) => s.setSyncSettingsOpen);
  const activeTab = useMobileStore((s) => s.activeSyncTab);
  const setActiveTab = useMobileStore((s) => s.setActiveSyncTab);
  const pendingSyncPrefill = useMobileStore((s) => s.pendingSyncPrefill);
  const applyPairingCode = useMobileStore((s) => s.applyPairingCode);
  const showBanner = useMobileStore((s) => s.showBanner);

  const [pasteBoxOpen, setPasteBoxOpen] = useState(false);
  const [rawCode, setRawCode] = useState('');
  const [applyingCode, setApplyingCode] = useState(false);
  const [codeFeedback, setCodeFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [localPrefill, setLocalPrefill] = useState<ParsedMobilePairing | null>(null);
  const prefill = localPrefill ?? pendingSyncPrefill;

  useEffect(() => {
    if (!open || !pasteBoxOpen) return;
    return registerMobileNestedBackHandler(() => {
      setPasteBoxOpen(false);
      return true;
    });
  }, [open, pasteBoxOpen]);

  const runApplyCode = async (input: string) => {
    setApplyingCode(true);
    setCodeFeedback(null);
    try {
      const res = await applyPairingCode(input);
      if (res.prefill) setLocalPrefill(res.prefill);
      if (res.ok && res.connected) {
        setRawCode('');
        setPasteBoxOpen(false);
        return;
      }
      if (res.ok && !res.connected) {
        setRawCode('');
        setPasteBoxOpen(false);
        showBanner({ message: '已填入同步服务器配置，请补充密码完成连接' });
        return;
      }
      setCodeFeedback({ ok: false, text: res.error || '未能解析该配置码' });
      setPasteBoxOpen(true);
    } finally {
      setApplyingCode(false);
    }
  };

  const handleOneTapPaste = async () => {
    setCodeFeedback(null);
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      if (clip && (/cure-sync:\/\/v1\//i.test(clip) || /[?&](?:pair|token)=/i.test(clip))) {
        await runApplyCode(clip);
        return;
      }
      if (clip) setRawCode(clip);
    } catch {
      // WebView clipboard permission unavailable -> open manual paste box cleanly
    }
    setPasteBoxOpen((v) => !v);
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
          onClick={() => setOpen(false)}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="多端同步中心"
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 34 }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-elevated)' }}
            className="cure-safe-bottom flex max-h-[90vh] w-full flex-col rounded-t-[24px] border-t border-[var(--hairline-strong)] px-4 pt-4 pb-6 shadow-[var(--shadow-modal)] md:mx-auto md:max-w-[560px]"
          >
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between pb-3">
              <div className="flex items-center gap-2">
                <Cloud size={18} style={{ color: 'var(--accent-seal)' }} />
                <span className="text-[16px] font-semibold text-ink">多端同步中心</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleOneTapPaste()}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-sunken px-3.5 text-[12.5px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-paper"
                >
                  <ClipboardPaste size={13.5} style={{ color: 'var(--accent-seal)' }} />
                  <span>粘贴配置码</span>
                </button>
                <button
                  type="button"
                  aria-label="关闭同步设置"
                  onClick={() => setOpen(false)}
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-muted"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* 1-Tap Pairing Bundle (`cure-sync://v1/...`) Paste Drawer */}
            {pasteBoxOpen && (
              <div className="mb-3 shrink-0 space-y-2 rounded-[14px] border border-[var(--hairline-strong)] bg-paper p-3">
                <div className="flex gap-2">
                  <input
                    autoFocus
                    value={rawCode}
                    onChange={(e) => setRawCode(e.target.value)}
                    placeholder="长按粘贴 cure-sync://v1/... 或电脑配对链接"
                    autoCapitalize="none"
                    className="min-h-[44px] min-w-0 flex-1 rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/70 px-3 font-mono text-[12.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={applyingCode || !rawCode.trim()}
                    onClick={() => void runApplyCode(rawCode)}
                    className="min-h-[44px] shrink-0 rounded-[10px] bg-[var(--accent-seal)] px-3.5 text-[13px] font-semibold text-[var(--ink-on-seal)] disabled:opacity-40"
                  >
                    {applyingCode ? '解析…' : '一键应用'}
                  </button>
                </div>
                {codeFeedback && (
                  <div className="text-[12.5px] text-[var(--sem-danger)]">{codeFeedback.text}</div>
                )}
              </div>
            )}

            {/* 4-Mode Touch Segment Bar (>= 44px hit targets, 0 truncation down to 360px) */}
            <div className="mb-3.5 grid shrink-0 grid-cols-4 gap-1 rounded-[14px] bg-sunken p-1">
              {SYNC_TABS.map((tab) => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className="flex min-h-[44px] items-center justify-center gap-1 rounded-[11px] px-1 text-[12px] font-semibold whitespace-nowrap transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                      color: active ? 'var(--ink-primary)' : 'var(--ink-muted)'
                    }}
                  >
                    <Icon
                      size={12.5}
                      className="shrink-0"
                      style={{ color: active ? 'var(--accent-seal)' : 'currentColor' }}
                    />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Scrollable Tab Content */}
            <div className="cure-no-scrollbar min-h-0 flex-1 overflow-y-auto pt-0.5">
              {activeTab === 'cloud' ? (
                <CloudServerSyncTab prefill={prefill} />
              ) : activeTab === 'webdav' ? (
                <WebDavSyncTab prefill={prefill} />
              ) : activeTab === 's3' ? (
                <S3SyncTab prefill={prefill} />
              ) : (
                <LanBridgeSyncTab
                  prefill={prefill}
                  onOpenCodePaste={() => void handleOneTapPaste()}
                />
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
