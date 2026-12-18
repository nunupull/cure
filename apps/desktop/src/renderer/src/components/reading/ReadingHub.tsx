import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  FileText,
  FileUp,
  Globe,
  Highlighter,
  Loader2,
  Send,
  Trash2,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import { HIGHLIGHT_COLOR_LIST, type Annotation, type HighlightColor } from '@cure/core';
import { desktopApi, isElectronEnv } from '../../store/api';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import { WebArticleReader } from './WebArticleReader';

const PdfReader = lazy(() => import('./PdfReader'));

const HL_VAR: Record<HighlightColor, string> = {
  amber: 'var(--hl-amber)',
  rose: 'var(--hl-rose)',
  moss: 'var(--hl-moss)',
  lake: 'var(--hl-lake)',
  plum: 'var(--hl-plum)'
};

export function ReadingHub() {
  const sources = useVaultStore((s) => s.sources);
  const annotations = useVaultStore((s) => s.annotations);
  const annotationIdsBySource = useVaultStore((s) => s.annotationIdsBySource);
  const createSource = useVaultStore((s) => s.createSource);
  const updateSource = useVaultStore((s) => s.updateSource);
  const deleteSource = useVaultStore((s) => s.deleteSource);
  const createAnnotation = useVaultStore((s) => s.createAnnotation);
  const updateAnnotation = useVaultStore((s) => s.updateAnnotation);
  const deleteAnnotation = useVaultStore((s) => s.deleteAnnotation);
  const sendAnnotationToDesk = useVaultStore((s) => s.sendAnnotationToDesk);

  const activeSourceId = useUiStore((s) => s.activeSourceId);
  const openSource = useUiStore((s) => s.openSource);
  const readingJumpRequest = useUiStore((s) => s.readingJumpRequest);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);

  const [kindFilter, setKindFilter] = useState<'all' | 'pdf' | 'web'>('all');
  const [clipModalOpen, setClipModalOpen] = useState(false);
  const [clipTab, setClipTab] = useState<'url' | 'html'>(isElectronEnv ? 'url' : 'html');
  const [clipUrl, setClipUrl] = useState('');
  const [clipHtml, setClipHtml] = useState('');
  const [clipBusy, setClipBusy] = useState(false);
  const [activeAnnId, setActiveAnnId] = useState<string | null>(null);
  const [jumpToPage, setJumpToPage] = useState<{ page: number; nonce: number } | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);

  const sourceList = useMemo(() => {
    return [...sources.values()]
      .filter((s) => kindFilter === 'all' || s.kind === kindFilter)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [sources, kindFilter]);

  const activeSource = (activeSourceId ? sources.get(activeSourceId) : undefined) ?? sourceList[0] ?? null;

  const activeAnnotations = useMemo<Annotation[]>(() => {
    if (!activeSource) return [];
    const ids = [...(annotationIdsBySource.get(activeSource.id) ?? [])];
    return ids
      .map((id) => annotations.get(id))
      .filter((a): a is Annotation => Boolean(a))
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  }, [activeSource, annotationIdsBySource, annotations]);

  useEffect(() => {
    if (!readingJumpRequest) return;
    if (readingJumpRequest.annotationId) {
      setActiveAnnId(readingJumpRequest.annotationId);
      const ann = annotations.get(readingJumpRequest.annotationId);
      if (ann && ann.page > 0) {
        setJumpToPage({ page: ann.page, nonce: readingJumpRequest.nonce });
      }
    } else if (readingJumpRequest.page) {
      setJumpToPage({ page: readingJumpRequest.page, nonce: readingJumpRequest.nonce });
    }
  }, [readingJumpRequest, annotations]);

  const handleImportPdf = async (): Promise<void> => {
    try {
      const meta = await desktopApi.pickAndImportPdf();
      if (!meta) return;
      const src = createSource({
        kind: 'pdf',
        title: meta.filename.replace(/\.pdf$/i, ''),
        blobId: meta.blobId,
        excerpt: `${(meta.size / (1024 * 1024)).toFixed(2)} MB`
      });
      openSource(src.id);
      toast.success(`已导入 PDF《${src.title}》`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入 PDF 失败');
    }
  };

  const handleClipSubmit = async (): Promise<void> => {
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
      const src = createSource({
        kind: 'web',
        title: clipped.title,
        url: clipped.url,
        contentHtml: clipped.contentHtml,
        contentMd: clipped.contentMd,
        excerpt: clipped.excerpt,
        author: clipped.author,
        siteName: clipped.siteName
      });
      openSource(src.id);
      setClipModalOpen(false);
      setClipUrl('');
      setClipHtml('');
      toast.success(`已离线剪藏《${src.title}》`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '剪藏失败');
    } finally {
      setClipBusy(false);
    }
  };

  const handleSend = (ann: Annotation, flowRole: 'aside' | 'body'): void => {
    if (!activeDeskId) {
      toast.error('请先打开或创建一个案台');
      return;
    }
    const res = sendAnnotationToDesk(ann.id, activeDeskId, flowRole);
    if (!res) return;
    toast.success(`已送入当前案台（${flowRole === 'aside' ? '眉批' : '正文'}）`, {
      action: {
        label: '前往查看',
        onClick: () => {
          openDesk(res.placement.deskId);
          selectSinglePlacement(res.placement.id);
          requestScrollToPlacement(res.placement.id);
        }
      }
    });
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-paper">
      {/* Left: source list */}
      <aside className="flex w-48 shrink-0 flex-col border-r border-[var(--hairline)] bg-shell/60 select-none xl:w-56">
        <div className="flex flex-col gap-2 border-b border-[var(--hairline)] p-3">
          <div className="flex items-center justify-between">
            <h1 className="text-[14px] font-semibold text-ink">书斋 · 阅览</h1>
            <span className="cure-tabular text-[11px] text-ink-faint">{sources.size} 份</span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => void handleImportPdf()}
              className="cure-wash inline-flex items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-1.5 py-1.5 text-[11.5px] font-medium whitespace-nowrap text-ink"
            >
              <FileUp size={12.5} className="shrink-0" />
              <span>PDF</span>
            </button>
            <button
              type="button"
              onClick={() => setClipModalOpen(true)}
              className="cure-wash inline-flex items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-1.5 py-1.5 text-[11.5px] font-medium whitespace-nowrap text-ink"
            >
              <Globe size={12.5} className="shrink-0" />
              <span>剪藏</span>
            </button>
          </div>
          <div className="flex items-center gap-1 rounded-[var(--radius-xs)] bg-sunken p-0.5 text-[11.5px]">
            {(['all', 'pdf', 'web'] as const).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={kindFilter === k}
                onClick={() => setKindFilter(k)}
                className="flex-1 rounded-[3px] py-0.5 font-medium"
                style={{
                  backgroundColor: kindFilter === k ? 'var(--surface-paper)' : 'transparent',
                  color: kindFilter === k ? 'var(--ink-primary)' : 'var(--ink-muted)'
                }}
              >
                {k === 'all' ? '全部' : k === 'pdf' ? 'PDF' : '网页'}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {sourceList.length === 0 ? (
            <p className="px-2 py-8 text-center text-[12px] text-ink-faint">
              导入 PDF 或离线剪藏网页后，可在此阅读、划线高亮并一键送入案台。
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              {sourceList.map((src) => {
                const isActive = activeSource?.id === src.id;
                const count = annotationIdsBySource.get(src.id)?.size ?? 0;
                return (
                  <div
                    key={src.id}
                    className="group cure-wash flex items-start gap-2 rounded-[var(--radius-sm)] px-2.5 py-2"
                    style={{
                      backgroundColor: isActive ? 'var(--wash-hover)' : undefined
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        openSource(src.id);
                        setActiveAnnId(null);
                      }}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        {src.kind === 'pdf' ? (
                          <FileText size={13} style={{ color: 'var(--accent-seal)' }} className="shrink-0" />
                        ) : (
                          <Globe size={13} style={{ color: 'var(--accent-indigo)' }} className="shrink-0" />
                        )}
                        <span className="truncate text-[12.5px] font-medium text-ink">{src.title}</span>
                      </div>
                      <div className="cure-tabular mt-0.5 flex items-center gap-2 text-[11px] text-ink-faint">
                        <span>{src.kind === 'pdf' ? (src.pageCount ? `${src.pageCount} 页` : 'PDF') : src.siteName || '网页'}</span>
                        {count > 0 && <span>· {count} 高亮</span>}
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除 ${src.title}`}
                      onClick={() => {
                        deleteSource(src.id);
                        toast('已删除资料及其高亮');
                      }}
                      className="rounded p-1 text-ink-faint opacity-0 hover:text-[var(--sem-danger)] group-hover:opacity-100"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Center: active reader */}
      <div className="relative min-w-0 flex-1 overflow-hidden">
        {!activeSource ? (
          <div className="flex h-full flex-col items-center justify-center bg-canvas/45 px-8 text-center">
            <BookOpen size={34} strokeWidth={1.3} className="text-ink-faint" />
            <h2 className="mt-3 text-[17px] font-semibold text-ink">沉浸式文献与剪藏阅览室</h2>
            <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-ink-muted">
              支持 PDF.js <code className="rounded bg-sunken px-1 text-[11.5px]">206 Range</code> 流式加载（划词 / 框选区域高亮、旋转坐标对齐）与 SSRF 加固的离线网页剪藏。所有摘录均可一键送入案台，并保留双向回跳溯源。
            </p>
            <div className="mt-5 flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => void handleImportPdf()}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-2 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
              >
                <FileUp size={14} />
                导入 PDF
              </button>
              <button
                type="button"
                onClick={() => setClipModalOpen(true)}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper px-4 py-2 text-[13px] font-medium text-ink"
              >
                <Globe size={14} />
                离线剪藏网页
              </button>
            </div>
          </div>
        ) : activeSource.kind === 'pdf' ? (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center gap-2 text-ink-muted">
                <Loader2 size={18} className="animate-spin" />
                <span className="text-[13px]">正在初始化 PDF 阅读器…</span>
              </div>
            }
          >
            <PdfReader
              source={activeSource}
              annotations={activeAnnotations}
              activeAnnotationId={activeAnnId}
              jumpToPageRequest={jumpToPage}
              onPageCountResolved={(cnt) => updateSource(activeSource.id, { pageCount: cnt })}
              onCreateHighlight={(payload) => {
                const ann = createAnnotation({ sourceId: activeSource.id, ...payload });
                setActiveAnnId(ann.id);
                toast.success('已保存 PDF 高亮');
              }}
              onSelectAnnotation={(id) => setActiveAnnId(id)}
            />
          </Suspense>
        ) : (
          <WebArticleReader
            source={activeSource}
            annotations={activeAnnotations}
            activeAnnotationId={activeAnnId}
            onCreateHighlight={(payload) => {
              const ann = createAnnotation({
                sourceId: activeSource.id,
                kind: 'web_text',
                page: 0,
                quote: payload.quote,
                anchorPrefix: payload.anchorPrefix,
                anchorSuffix: payload.anchorSuffix,
                color: payload.color
              });
              setActiveAnnId(ann.id);
              toast.success('已保存网页高亮');
            }}
            onSelectAnnotation={(id) => setActiveAnnId(id)}
          />
        )}
      </div>

      {/* Right: annotations & excerpt-to-desk rail */}
      {activeSource && (
        <aside className="flex w-56 shrink-0 flex-col border-l border-[var(--hairline)] bg-shell/60 text-[12.5px] xl:w-68">
          <div className="flex items-center justify-between border-b border-[var(--hairline)] px-3.5 py-2.5">
            <span className="flex items-center gap-1.5 font-semibold text-ink">
              <Highlighter size={14} style={{ color: 'var(--accent-seal)' }} />
              高亮与摘录
            </span>
            <span className="cure-tabular text-[11px] text-ink-faint">{activeAnnotations.length}</span>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5">
            {activeAnnotations.length === 0 ? (
              <p className="px-2 py-10 text-center text-[12px] text-ink-faint">
                在左侧正文中选中文字{activeSource.kind === 'pdf' ? '或切换「框选」' : ''}即可添加高亮。
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {activeAnnotations.map((ann) => {
                  const isActive = ann.id === activeAnnId;
                  const hlColor = HL_VAR[ann.color] ?? 'var(--hl-amber)';
                  return (
                    <div
                      key={ann.id}
                      onClick={() => {
                        setActiveAnnId(ann.id);
                        if (ann.page > 0) setJumpToPage({ page: ann.page, nonce: Date.now() });
                      }}
                      className="cursor-pointer rounded-[var(--radius-sm)] border-l-[3px] bg-paper p-2.5 transition-shadow"
                      style={{
                        borderLeftColor: hlColor,
                        boxShadow: isActive ? '0 0 0 1.5px var(--accent-seal)' : 'var(--shadow-leaf)'
                      }}
                    >
                      <div className="mb-1 flex items-center justify-between text-[11px] text-ink-faint">
                        <span className="cure-tabular">
                          {ann.page > 0 ? `第 ${ann.page} 页` : '正文'}
                          {ann.kind === 'pdf_area' ? ' · 区域' : ''}
                          {ann.leafId ? ' · 已入案台' : ''}
                        </span>
                        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          {HIGHLIGHT_COLOR_LIST.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              aria-label={c.label}
                              onClick={() => updateAnnotation(ann.id, { color: c.id })}
                              className="h-2.5 w-2.5 rounded-full"
                              style={{
                                backgroundColor: `var(${c.cssVar})`,
                                outline: ann.color === c.id ? '1.5px solid var(--ink-primary)' : undefined
                              }}
                            />
                          ))}
                          <button
                            type="button"
                            aria-label="删除高亮"
                            onClick={() => deleteAnnotation(ann.id)}
                            className="ml-1 text-ink-faint hover:text-[var(--sem-danger)]"
                          >
                            <Trash2 size={11.5} />
                          </button>
                        </div>
                      </div>

                      <p className="line-clamp-5 text-[12px] leading-relaxed text-ink">
                        {ann.quote || `（第 ${ann.page} 页区域框选）`}
                      </p>

                      {editingNoteId === ann.id ? (
                        <textarea
                          autoFocus
                          rows={2}
                          defaultValue={ann.note}
                          placeholder="写一句批注…"
                          onClick={(e) => e.stopPropagation()}
                          onBlur={(e) => {
                            updateAnnotation(ann.id, { note: e.target.value });
                            setEditingNoteId(null);
                          }}
                          className="mt-2 w-full resize-none rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-sunken/60 p-1.5 text-[11.5px] text-ink"
                        />
                      ) : (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditingNoteId(ann.id);
                          }}
                          className="mt-1.5 block w-full text-left text-[11.5px] text-ink-muted hover:text-ink"
                        >
                          {ann.note || '+ 添加批注'}
                        </button>
                      )}

                      <div
                        className="mt-2 flex items-center gap-1 border-t border-[var(--hairline)] pt-1.5 text-[11px]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => handleSend(ann, 'aside')}
                          className="cure-wash inline-flex flex-1 items-center justify-center gap-1 rounded-[var(--radius-xs)] bg-[var(--accent-seal-soft)] px-1.5 py-1 font-medium text-[var(--accent-seal)]"
                        >
                          <Send size={10.5} />
                          送为眉批
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSend(ann, 'body')}
                          className="cure-wash inline-flex flex-1 items-center justify-center gap-1 rounded-[var(--radius-xs)] bg-sunken px-1.5 py-1 font-medium text-ink-secondary"
                        >
                          <Send size={10.5} />
                          送为正文
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>
      )}

      {/* Web clip modal */}
      {clipModalOpen && (
        <div
          className="fixed inset-0 flex items-center justify-center bg-[var(--surface-scrim)] p-4"
          style={{ zIndex: 'var(--z-modal)' }}
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) setClipModalOpen(false);
          }}
        >
          <div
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
                onClick={() => setClipModalOpen(false)}
                className="cure-wash rounded p-1 text-ink-muted"
              >
                <X size={15} />
              </button>
            </div>

            <div className="flex flex-col gap-3 p-5 text-[13px]">
              <div className="flex items-center gap-1 rounded-[var(--radius-sm)] bg-sunken p-0.5 text-[12px]">
                <button
                  type="button"
                  aria-pressed={clipTab === 'url'}
                  onClick={() => setClipTab('url')}
                  className="flex-1 rounded-[4px] py-1 font-medium"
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
                  className="flex-1 rounded-[4px] py-1 font-medium"
                  style={{
                    backgroundColor: clipTab === 'html' ? 'var(--surface-paper)' : 'transparent',
                    color: clipTab === 'html' ? 'var(--ink-primary)' : 'var(--ink-muted)'
                  }}
                >
                  粘贴 HTML / 正文（全平台离线）
                </button>
              </div>

              <label className="flex flex-col gap-1">
                <span className="text-[12px] text-ink-muted">
                  {clipTab === 'url' ? '目标网页 URL（内置 SSRF 与 DNS Pinning 校验）' : '来源 URL（可选，用于溯源）'}
                </span>
                <input
                  value={clipUrl}
                  onChange={(e) => setClipUrl(e.target.value)}
                  placeholder="https://example.com/article"
                  className="rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-3 py-1.5 text-[13px] text-ink"
                />
              </label>

              {clipTab === 'html' && (
                <label className="flex flex-col gap-1">
                  <span className="text-[12px] text-ink-muted">
                    粘贴网页源代码（Readability 自动提纯正文）或纯文本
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
                  onClick={() => setClipModalOpen(false)}
                  className="cure-wash rounded-[var(--radius-sm)] px-3.5 py-1.5 text-[12.5px] text-ink-secondary"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={clipBusy || (clipTab === 'url' ? !clipUrl.trim() : !clipHtml.trim())}
                  onClick={() => void handleClipSubmit()}
                  className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-45"
                >
                  {clipBusy && <Loader2 size={13} className="animate-spin" />}
                  {clipBusy ? '正在提纯…' : '保存至书斋'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
