import { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CalendarDays, Cloud, CloudOff, Monitor, Moon, Plus, Share2, Sun, Wifi, X } from 'lucide-react';
import type { Desk, Folio, Placement, ThemePreference, Thread } from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { todayIsoDate } from '../sync/mobileMutations';
import { haptic } from '../utils/haptic';
import { shareDeskManuscriptMarkdown } from '../utils/mobileShare';
import { CureLogo } from './CureLogo';

const COVER_ACCENTS = [
  'var(--accent-seal)',
  'var(--accent-indigo)',
  'var(--sem-success)',
  'var(--sem-warning)'
];

function MiniConstellation({
  folios,
  placements,
  threads
}: {
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
}) {
  const { viewBox, normFolios, normPlaces, normLines } = useMemo(() => {
    const rects = [
      ...folios.map((f) => ({ x: f.x, y: f.y, w: f.width, h: f.height })),
      ...placements.map((p) => ({ x: p.x, y: p.y, w: p.width, h: p.height > 0 ? p.height : 200 }))
    ];
    if (rects.length === 0) {
      return { viewBox: '0 0 260 72', normFolios: [], normPlaces: [], normLines: [] };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of rects) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    }
    const pad = 40;
    const w = Math.max(240, maxX - minX + pad * 2);
    const h = Math.max(120, maxY - minY + pad * 2);
    const ox = minX - pad;
    const oy = minY - pad;
    const placeMap = new Map(placements.map((p) => [p.id, p]));
    const lines = threads
      .map((t) => {
        const a = placeMap.get(t.fromId);
        const b = placeMap.get(t.toId);
        if (!a || !b) return null;
        return {
          id: t.id,
          kind: t.kind,
          x1: a.x - ox + a.width / 2,
          y1: a.y - oy + (a.height > 0 ? a.height : 200) / 2,
          x2: b.x - ox + b.width / 2,
          y2: b.y - oy + (b.height > 0 ? b.height : 200) / 2
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    return {
      viewBox: `0 0 ${w} ${h}`,
      normFolios: folios.map((f) => ({ id: f.id, x: f.x - ox, y: f.y - oy, w: f.width, h: f.height })),
      normPlaces: placements.map((p) => ({
        id: p.id,
        x: p.x - ox,
        y: p.y - oy,
        w: p.width,
        h: p.height > 0 ? p.height : 200,
        role: p.flowRole
      })),
      normLines: lines
    };
  }, [folios, placements, threads]);

  return (
    <svg
      viewBox={viewBox}
      preserveAspectRatio="xMidYMid meet"
      className="h-[66px] w-full rounded-[10px] bg-sunken/75 p-1.5 ring-1 ring-[var(--hairline)]"
      aria-hidden="true"
    >
      {normFolios.map((f) => (
        <rect
          key={f.id}
          x={f.x}
          y={f.y}
          width={f.w}
          height={f.h}
          rx={24}
          fill="var(--wash-subtle)"
          stroke="var(--hairline-strong)"
          strokeWidth={8}
        />
      ))}
      {normLines.map((l) => (
        <line
          key={l.id}
          x1={l.x1}
          y1={l.y1}
          x2={l.x2}
          y2={l.y2}
          stroke={l.kind === 'spine' ? 'var(--accent-seal)' : 'var(--accent-indigo)'}
          strokeWidth={l.kind === 'spine' ? 12 : 9}
          strokeDasharray={l.kind === 'spine' ? undefined : '24 18'}
          strokeOpacity={0.75}
        />
      ))}
      {normPlaces.map((p) => (
        <rect
          key={p.id}
          x={p.x}
          y={p.y}
          width={p.w}
          height={p.h}
          rx={18}
          fill={p.role === 'aside' ? 'var(--accent-seal)' : 'var(--surface-paper)'}
          fillOpacity={p.role === 'aside' ? 0.45 : 0.92}
          stroke="var(--hairline-strong)"
          strokeWidth={6}
        />
      ))}
    </svg>
  );
}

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
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const pendingOutboxCount = useMobileStore((s) => s.pendingOutboxCount);
  const setSyncSettingsOpen = useMobileStore((s) => s.setSyncSettingsOpen);
  const setJournalOpen = useMobileStore((s) => s.setJournalOpen);
  const leaves = useMobileStore((s) => s.leaves);
  const theme = useMobileStore((s) => s.theme);
  const setTheme = useMobileStore((s) => s.setTheme);
  const showBanner = useMobileStore((s) => s.showBanner);
  const todayLeaf = leaves.find((l) => l.daybookDate === todayIsoDate()) ?? null;

  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');

  const handleCreate = async (): Promise<void> => {
    const t = newTitle.trim() || '新白板';
    await createDesk(t);
    setNewTitle('');
    setCreating(false);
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

          {/* Apple Wallet overlapping folio covers */}
          <div className="cure-no-scrollbar cure-safe-bottom flex-1 overflow-y-auto px-5 pt-2 pb-12">
            <div className="mx-auto flex max-w-[440px] flex-col">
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
                    className="cure-paper-card relative w-full overflow-hidden rounded-[20px] p-4 text-left transition-transform"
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
                      <div className="min-w-0">
                        <div className="truncate text-[16px] font-semibold tracking-tight text-ink">
                          {desk.title}
                        </div>
                        <div className="mt-0.5 text-[12px] text-ink-muted">
                          {dPlaces.length} 张卡片 · {dFolios.length} 个分组
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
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
                              leaves
                            }).then((res) => {
                              if (res.ok && res.mode === 'download') {
                                showBanner({ message: `已导出「${desk.title}.md」长文` });
                              }
                            });
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              e.stopPropagation();
                              void shareDeskManuscriptMarkdown({
                                desk,
                                folios,
                                placements,
                                threads,
                                leaves
                              });
                            }
                          }}
                          className="inline-flex min-h-[28px] items-center gap-1 rounded-full bg-sunken px-2.5 py-0.5 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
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

              {/* New Desk cover */}
              <motion.div
                initial={{ y: 24, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                transition={{ delay: 0.14 }}
                className="mt-4"
              >
                {creating ? (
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
                      placeholder="输入新白板名称…"
                      className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-[15px] text-ink placeholder:text-ink-faint focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="rounded-[12px] bg-[var(--accent-seal)] px-4 py-2 text-[13.5px] font-medium text-[var(--ink-on-seal)]"
                    >
                      创建
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    onClick={() => setCreating(true)}
                    className="flex w-full items-center justify-center gap-2 rounded-[18px] border border-dashed border-[var(--hairline-strong)] bg-sunken/40 py-4 text-[14px] font-medium text-ink-secondary active:scale-[0.985]"
                  >
                    <Plus size={16} style={{ color: 'var(--accent-seal)' }} />
                    新建白板
                  </button>
                )}
              </motion.div>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
