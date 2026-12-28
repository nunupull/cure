import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  CalendarDays, Check, Cloud, CloudOff, Layers,
  Pencil, Plus, Share2, Trash2, Wifi, X
} from 'lucide-react';
import type { Desk } from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { todayIsoDate } from '../sync/mobileMutations';
import { haptic } from '../utils/haptic';
import { shareDeskManuscriptMarkdown } from '../utils/mobileShare';
import { registerMobileNestedBackHandler } from '../utils/useAndroidBackButton';
import { CureLogo } from './CureLogo';
import { MiniConstellation } from './MiniConstellation';
import { MobileAppearanceTrigger } from './MobileAppearancePopover';

const COVER_ACCENTS = [
  'var(--accent-seal)',
  'var(--accent-indigo)',
  'var(--sem-success)',
  'var(--sem-warning)'
];

export function WalletDeck() {
  const walletOpen = useMobileStore((s) => s.walletOpen);
  const setWalletOpen = useMobileStore((s) => s.setWalletOpen);
  const desks = useMobileStore((s) => s.desks);
  const folios = useMobileStore((s) => s.folios);
  const placements = useMobileStore((s) => s.placements);
  const threads = useMobileStore((s) => s.threads);
  const activeDeskId = useMobileStore((s) => s.activeDeskId);
  const setActiveDesk = useMobileStore((s) => s.setActiveDesk);
  const createDesk = useMobileStore((s) => s.createDesk);
  const createSubDeskPortal = useMobileStore((s) => s.createSubDeskPortal);
  const renameDesk = useMobileStore((s) => s.renameDesk);
  const deleteDesk = useMobileStore((s) => s.deleteDesk);
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const pendingOutboxCount = useMobileStore((s) => s.pendingOutboxCount);
  const setSyncSettingsOpen = useMobileStore((s) => s.setSyncSettingsOpen);
  const setJournalOpen = useMobileStore((s) => s.setJournalOpen);
  const leaves = useMobileStore((s) => s.leaves);
  const sources = useMobileStore((s) => s.sources);
  const showBanner = useMobileStore((s) => s.showBanner);
  const todayLeaf = leaves.find((l) => l.daybookDate === todayIsoDate()) ?? null;

  const [creatingMode, setCreatingMode] = useState<'none' | 'desk' | 'subdesk'>('none');
  const [newTitle, setNewTitle] = useState('');
  const [renamingDeskId, setRenamingDeskId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  useEffect(() => {
    if (!walletOpen || (renamingDeskId === null && creatingMode === 'none')) return;
    return registerMobileNestedBackHandler(() => {
      if (renamingDeskId !== null) {
        setRenamingDeskId(null);
        return true;
      }
      if (creatingMode !== 'none') {
        setCreatingMode('none');
        return true;
      }
      return false;
    });
  }, [walletOpen, renamingDeskId, creatingMode]);

  const handleCreate = async (): Promise<void> => {
    const t = newTitle.trim() || (creatingMode === 'subdesk' ? '新子白板' : '新白板');
    if (creatingMode === 'subdesk') {
      await createSubDeskPortal(t);
      setWalletOpen(false);
    } else {
      await createDesk(t);
    }
    setNewTitle('');
    setCreatingMode('none');
  };

  return (
    <AnimatePresence>
      {walletOpen && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="全部白板"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          style={{ backgroundColor: 'var(--surface-canvas)' }}
          className="fixed inset-0 z-50 flex flex-col"
        >
          {/* Header */}
          <div className="cure-safe-top flex items-center justify-between px-5 pt-4 pb-3">
            <div className="flex items-center gap-2.5">
              <CureLogo size={20} />
              <span className="text-[16px] font-semibold tracking-tight text-ink">全部白板</span>
              <button
                type="button"
                onClick={() => setSyncSettingsOpen(true)}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-full px-3 text-[12px] font-medium active:scale-95"
                style={{
                  backgroundColor:
                    connectionMode === 'lan' ||
                    connectionMode === 'cloud' ||
                    connectionMode === 'webdav' ||
                    connectionMode === 's3'
                      ? 'var(--sem-success-soft)'
                      : connectionMode === 'offline'
                        ? 'var(--sem-warning-soft)'
                        : 'var(--wash-subtle)',
                  color:
                    connectionMode === 'lan' ||
                    connectionMode === 'cloud' ||
                    connectionMode === 'webdav' ||
                    connectionMode === 's3'
                      ? 'var(--sem-success)'
                      : connectionMode === 'offline'
                        ? 'var(--sem-warning)'
                        : 'var(--ink-muted)'
                }}
              >
                {connectionMode === 'lan' ? (
                  <Wifi size={10.5} />
                ) : connectionMode === 'cloud' ||
                  connectionMode === 'webdav' ||
                  connectionMode === 's3' ? (
                  <Cloud size={10.5} />
                ) : (
                  <CloudOff size={10.5} />
                )}
                <span>
                  {connectionMode === 'lan'
                    ? '直连桌面'
                    : connectionMode === 'cloud'
                      ? pendingOutboxCount > 0
                        ? `同步中 · ${pendingOutboxCount}`
                        : '云端实时'
                      : connectionMode === 'webdav'
                        ? pendingOutboxCount > 0
                          ? `WebDAV · ${pendingOutboxCount}`
                          : 'WebDAV 就绪'
                        : connectionMode === 's3'
                          ? pendingOutboxCount > 0
                            ? `S3 · ${pendingOutboxCount}`
                            : 'S3 就绪'
                          : connectionMode === 'offline'
                          ? pendingOutboxCount > 0
                            ? `离线 · ${pendingOutboxCount} 待同步`
                            : '离线缓存'
                          : '多端同步'}
                </span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <MobileAppearanceTrigger />

              <button
                type="button"
                aria-label="关闭白板列表"
                onClick={() => setWalletOpen(false)}
                className="flex h-11 w-11 items-center justify-center rounded-[10px] bg-sunken text-ink-secondary ring-1 ring-[var(--hairline)]"
              >
                <X size={16} strokeWidth={1.65} />
              </button>
            </div>
          </div>

          {/* Apple Wallet overlapping folio covers (2-column non-overlapping grid on >= 768px tablets) */}
          <div className="cure-no-scrollbar cure-safe-bottom flex-1 overflow-y-auto px-5 pt-2 pb-12">
            <div className="mx-auto flex max-w-[440px] flex-col md:max-w-[860px]">
              {/* Quick Today Journal entry card */}
              <button
                type="button"
                onClick={() => setJournalOpen(true)}
                style={{ backgroundColor: 'var(--surface-paper)' }}
                className="cure-paper-card mb-3.5 flex w-full items-center justify-between rounded-[16px] px-4 py-3 text-left active:scale-[0.985]"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]"
                    style={{ backgroundColor: 'var(--accent-seal-soft)', color: 'var(--accent-seal)' }}
                  >
                    <CalendarDays size={17} />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold text-ink">今日日记 · {todayIsoDate()}</div>
                    <div className="truncate text-[12px] text-ink-muted">
                      {todayLeaf?.plainText ? todayLeaf.plainText.slice(0, 36) : '随手记下今天的一段思考或待办'}
                    </div>
                  </div>
                </div>
              </button>

              <div className="flex flex-col md:grid md:grid-cols-2 md:gap-4">
              {desks.map((desk: Desk, idx: number) => {
                const dFolios = folios.filter((f) => f.deskId === desk.id);
                const dPlaces = placements.filter((p) => p.deskId === desk.id);
                const dThreads = threads.filter((t) => t.deskId === desk.id);
                const isActive = desk.id === activeDeskId;
                const accent = COVER_ACCENTS[idx % COVER_ACCENTS.length]!;

                return (
                  <motion.div
                    key={desk.id}
                    initial={{ y: 28, opacity: 0 }}
                    animate={{ y: 0, opacity: 1 }}
                    transition={{
                      type: 'spring',
                      stiffness: 340,
                      damping: 30,
                      delay: Math.min(idx * 0.04, 0.24)
                    }}
                    className="cure-paper-card relative w-full overflow-hidden rounded-[20px] p-4 text-left transition-transform md:!mt-0"
                    style={{
                      marginTop: idx === 0 ? 0 : -14,
                      zIndex: idx + 1,
                      backgroundColor: 'var(--surface-paper)',
                      boxShadow: isActive
                        ? '0 0 0 1.5px var(--accent-seal), var(--shadow-leaf)'
                        : '0 0 0 1px var(--hairline-strong), var(--shadow-leaf)'
                    }}
                  >
                    {/* Subtle spine stripe */}
                    <div
                      aria-hidden="true"
                      className="absolute top-4 bottom-4 left-0 w-[3.5px] rounded-r-full"
                      style={{ backgroundColor: isActive ? 'var(--accent-seal)' : accent }}
                    />

                    <div className="mb-2.5 pl-2">
                      {renamingDeskId === desk.id ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            autoFocus
                            aria-label="编辑白板名称"
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void renameDesk(desk.id, renameDraft);
                                setRenamingDeskId(null);
                              } else if (e.key === 'Escape') {
                                setRenamingDeskId(null);
                              }
                            }}
                            className="min-h-[44px] min-w-0 flex-1 rounded-[8px] border border-[var(--accent-seal)] bg-sunken px-2.5 text-[14px] font-semibold text-ink focus:outline-none"
                          />
                          <button
                            type="button"
                            aria-label="保存白板名称"
                            onClick={() => {
                              void renameDesk(desk.id, renameDraft);
                              setRenamingDeskId(null);
                            }}
                            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-seal)] text-[var(--ink-on-seal)]"
                          >
                            <Check size={15} />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setActiveDesk(desk.id)}
                          className="block min-h-[44px] w-full text-left"
                        >
                          <div className="truncate text-[16px] font-semibold tracking-tight text-ink">
                            {desk.title}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[12px] text-ink-muted">
                            <span className="cure-tabular">
                              {dPlaces.length} 张卡片 · {dFolios.length} 个分组
                            </span>
                            {isActive && (
                              <span className="rounded-full bg-[var(--accent-seal-soft)] px-2 py-0.5 text-[12px] font-medium text-[var(--accent-seal)]">
                                当前
                              </span>
                            )}
                          </div>
                        </button>
                      )}

                      <div className="mt-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          aria-label={`重命名「${desk.title}」`}
                          onClick={() => {
                            haptic(6);
                            setRenamingDeskId(desk.id);
                            setRenameDraft(desk.title);
                          }}
                          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-sunken text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
                        >
                          <Pencil size={13.5} />
                        </button>
                        <button
                          type="button"
                          aria-label={`导出「${desk.title}」长文`}
                          onClick={() => {
                            haptic(8);
                            void shareDeskManuscriptMarkdown({
                              desk,
                              folios,
                              placements,
                              threads,
                              leaves,
                              sources
                            }).then((res) => {
                              if (res.ok && res.mode === 'download') {
                                showBanner({ message: `已导出「${desk.title}.md」长文` });
                              }
                            });
                          }}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-sunken px-3.5 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
                        >
                          <Share2 size={12} />
                          <span>导出长文</span>
                        </button>
                        {desks.length > 1 && (
                          <button
                            type="button"
                            aria-label={`删除「${desk.title}」`}
                            onClick={() => {
                              haptic(10);
                              void deleteDesk(desk.id);
                            }}
                            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-sunken text-ink-muted ring-1 ring-[var(--hairline)] active:scale-95"
                          >
                            <Trash2 size={13.5} />
                          </button>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      aria-label={`打开白板「${desk.title}」`}
                      onClick={() => setActiveDesk(desk.id)}
                      className="block w-full pl-2 text-left"
                    >
                      <MiniConstellation folios={dFolios} placements={dPlaces} threads={dThreads} />
                    </button>
                  </motion.div>
                );
              })}
              </div>

              {/* New Desk cover */}
              <motion.div
                initial={{ y: 24, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                transition={{ delay: 0.14 }}
                className="mt-4"
              >
                {creatingMode !== 'none' ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleCreate();
                    }}
                    className="cure-paper-card flex items-center gap-2 rounded-[18px] p-3"
                  >
                    <input
                      autoFocus
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      placeholder={
                        creatingMode === 'subdesk'
                          ? '输入子白板名称（将在当前白板放入入口）…'
                          : '输入新白板名称…'
                      }
                      className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-[15px] text-ink placeholder:text-ink-faint focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setCreatingMode('none')}
                      className="min-h-[44px] rounded-[12px] bg-sunken px-3.5 text-[13px] font-medium text-ink-secondary"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="min-h-[44px] rounded-[12px] bg-[var(--accent-seal)] px-4 text-[13.5px] font-medium text-[var(--ink-on-seal)]"
                    >
                      创建
                    </button>
                  </form>
                ) : (
                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setCreatingMode('desk')}
                      className="flex min-h-[48px] items-center justify-center gap-1.5 rounded-[18px] border border-dashed border-[var(--hairline-strong)] bg-sunken/40 text-[13.5px] font-medium text-ink-secondary active:scale-[0.985]"
                    >
                      <Plus size={15.5} style={{ color: 'var(--accent-seal)' }} />
                      新建白板
                    </button>
                    <button
                      type="button"
                      onClick={() => setCreatingMode('subdesk')}
                      className="flex min-h-[48px] items-center justify-center gap-1.5 rounded-[18px] border border-dashed border-[var(--hairline-strong)] bg-sunken/40 text-[13.5px] font-medium text-ink-secondary active:scale-[0.985]"
                    >
                      <Layers size={15} style={{ color: 'var(--accent-indigo)' }} />
                      新建子白板
                    </button>
                  </div>
                )}
              </motion.div>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
