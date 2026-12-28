import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  CalendarDays, Check, Cloud, CloudOff, Layers, Monitor,
  Moon, Pencil, Plus, Share2, Sun, Trash2, Wifi, X
} from 'lucide-react';
import type { Desk, ThemePreference } from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { todayIsoDate } from '../sync/mobileMutations';
import { haptic } from '../utils/haptic';
import { shareDeskManuscriptMarkdown } from '../utils/mobileShare';
import { CureLogo } from './CureLogo';
import { MiniConstellation } from './MiniConstellation';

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
  const theme = useMobileStore((s) => s.theme);
  const setTheme = useMobileStore((s) => s.setTheme);
  const showBanner = useMobileStore((s) => s.showBanner);
  const todayLeaf = leaves.find((l) => l.daybookDate === todayIsoDate()) ?? null;

  const [creatingMode, setCreatingMode] = useState<'none' | 'desk' | 'subdesk'>('none');
  const [newTitle, setNewTitle] = useState('');
  const [renamingDeskId, setRenamingDeskId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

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

  const themes: Array<{ id: ThemePreference; icon: typeof Sun; label: string }> = [
    { id: 'system', icon: Monitor, label: '自动' },
    { id: 'light', icon: Sun, label: '浅色' },
    { id: 'dark', icon: Moon, label: '深色' }
  ];

  return (
    <AnimatePresence>
      {walletOpen && (
        <motion.div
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
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium active:scale-95"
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
              <div className="flex items-center rounded-full bg-sunken p-0.5 ring-1 ring-[var(--hairline)]">
                {themes.map((t) => {
                  const Icon = t.icon;
                  const active = theme === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      aria-label={t.label}
                      onClick={() => setTheme(t.id)}
                      className="flex h-7 w-7 items-center justify-center rounded-full transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                        color: active ? 'var(--ink-primary)' : 'var(--ink-muted)'
                      }}
                    >
                      <Icon size={13} />
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                aria-label="关闭白板列表"
                onClick={() => setWalletOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-sunken text-ink-secondary ring-1 ring-[var(--hairline)]"
              >
                <X size={16} />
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
                  <motion.button
                    key={desk.id}
                    type="button"
                    initial={{ y: 28, opacity: 0 }}
                    animate={{ y: 0, opacity: 1 }}
                    transition={{
                      type: 'spring',
                      stiffness: 340,
                      damping: 30,
                      delay: Math.min(idx * 0.04, 0.24)
                    }}
                    whileTap={{ scale: 0.985 }}
                    onClick={() => setActiveDesk(desk.id)}
                    className="cure-paper-card relative w-full overflow-hidden rounded-[20px] p-4 text-left transition-transform md:!mt-0"
                    style={{
                      marginTop: idx === 0 ? 0 : -14,
                      zIndex: idx + 1,
                      backgroundColor: 'var(--surface-paper)',
                      boxShadow: isActive
                        ? '0 0 0 1.5px var(--accent-seal), 0 -4px 20px oklch(0.05 0.004 72 / 0.28)'
                        : '0 0 0 1px var(--hairline-strong), 0 -6px 18px oklch(0.05 0.004 72 / 0.22)'
                    }}
                  >
                    {/* Subtle spine stripe */}
                    <div
                      aria-hidden="true"
                      className="absolute top-4 bottom-4 left-0 w-[3.5px] rounded-r-full"
                      style={{ backgroundColor: isActive ? 'var(--accent-seal)' : accent }}
                    />

                    <div className="mb-3 flex items-center justify-between gap-2 pl-2">
                      <div className="min-w-0 flex-1">
                        {renamingDeskId === desk.id ? (
                          <div
                            className="flex items-center gap-1.5"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              autoFocus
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
                              className="min-h-[34px] min-w-0 flex-1 rounded-[8px] border border-[var(--accent-seal)] bg-sunken px-2.5 text-[14px] font-semibold text-ink focus:outline-none"
                            />
                            <span
                              role="button"
                              tabIndex={0}
                              aria-label="保存白板名称"
                              onClick={() => {
                                void renameDesk(desk.id, renameDraft);
                                setRenamingDeskId(null);
                              }}
                              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--accent-seal)] text-[var(--ink-on-seal)]"
                            >
                              <Check size={14} />
                            </span>
                          </div>
                        ) : (
                          <>
                            <div className="truncate text-[16px] font-semibold tracking-tight text-ink">
                              {desk.title}
                            </div>
                            <div className="mt-0.5 text-[12px] text-ink-muted">
                              {dPlaces.length} 张卡片 · {dFolios.length} 个分组
                            </div>
                          </>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <span
                          role="button"
                          tabIndex={0}
                          aria-label={`重命名「${desk.title}」`}
                          onClick={(e) => {
                            e.stopPropagation();
                            haptic(6);
                            setRenamingDeskId(desk.id);
                            setRenameDraft(desk.title);
                          }}
                          className="flex h-8 w-8 items-center justify-center rounded-full bg-sunken text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
                        >
                          <Pencil size={12.5} />
                        </span>
                        {desks.length > 1 && (
                          <span
                            role="button"
                            tabIndex={0}
                            aria-label={`删除「${desk.title}」`}
                            onClick={(e) => {
                              e.stopPropagation();
                              haptic(10);
                              void deleteDesk(desk.id);
                            }}
                            className="flex h-8 w-8 items-center justify-center rounded-full bg-sunken text-ink-muted ring-1 ring-[var(--hairline)] active:scale-95"
                          >
                            <Trash2 size={12.5} />
                          </span>
                        )}
                        <span
                          role="button"
                          tabIndex={0}
                          aria-label={`导出「${desk.title}」长文`}
                          onClick={(e) => {
                            e.stopPropagation();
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
                          className="inline-flex min-h-[30px] items-center gap-1 rounded-full bg-sunken px-2.5 py-0.5 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
                        >
                          <Share2 size={11.5} />
                          <span>导出长文</span>
                        </span>
                        {isActive && (
                          <span className="shrink-0 rounded-full bg-[var(--accent-seal-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--accent-seal)]">
                            当前
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="pl-2">
                      <MiniConstellation folios={dFolios} placements={dPlaces} threads={dThreads} />
                    </div>
                  </motion.button>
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
                      className="min-h-[38px] rounded-[12px] bg-sunken px-3 text-[13px] font-medium text-ink-secondary"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="min-h-[38px] rounded-[12px] bg-[var(--accent-seal)] px-4 text-[13.5px] font-medium text-[var(--ink-on-seal)]"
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
