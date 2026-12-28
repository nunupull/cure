import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import {
  BookOpen, Download, FileSpreadsheet, FileText, FileUp, Globe, Loader2,
  PanelLeftClose, PanelLeftOpen, PanelRightOpen, Presentation, Trash2, Upload
} from 'lucide-react';
import { toast } from 'sonner';
import { getSourceKindBadge, type Annotation, type Leaf } from '@cure/core';
import { desktopApi } from '../../store/api';
import { undoStack, useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import { serializeBibTeX } from '../manuscript/manuscriptClientExport';
import { ReadingAnnotationRail } from './ReadingAnnotationRail';
import { ReadingWebClipModal } from './ReadingWebClipModal';
import { WebArticleReader } from './WebArticleReader';
import { commitImportedDocumentToStore, importBibliographyFileToStore, importDroppedFilesToReadingHub } from './readingImportHelpers';

const PdfReader = lazy(() => import('./PdfReader'));

export function ReadingHub() {
  const sources = useVaultStore((s) => s.sources);
  const leaves = useVaultStore((s) => s.leaves);
  const annotations = useVaultStore((s) => s.annotations);
  const annotationIdsBySource = useVaultStore((s) => s.annotationIdsBySource);
  const createSource = useVaultStore((s) => s.createSource);
  const updateSource = useVaultStore((s) => s.updateSource);
  const deleteSource = useVaultStore((s) => s.deleteSource);
  const createAnnotation = useVaultStore((s) => s.createAnnotation);
  const updateAnnotation = useVaultStore((s) => s.updateAnnotation);
  const deleteAnnotation = useVaultStore((s) => s.deleteAnnotation);
  const sendAnnotationToDesk = useVaultStore((s) => s.sendAnnotationToDesk);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);

  const activeSourceId = useUiStore((s) => s.activeSourceId);
  const openSource = useUiStore((s) => s.openSource);
  const readingJumpRequest = useUiStore((s) => s.readingJumpRequest);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);

  const [kindFilter, setKindFilter] = useState<'all' | 'pdf' | 'doc' | 'web'>('all');
  const [clipModalOpen, setClipModalOpen] = useState(false);
  const [importingDoc, setImportingDoc] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [activeAnnId, setActiveAnnId] = useState<string | null>(null);
  const [flashAnnId, setFlashAnnId] = useState<string | null>(null);
  const [jumpToPage, setJumpToPage] = useState<{ page: number; annotationId?: string; nonce: number } | null>(null);
  const [leftRailOpen, setLeftRailOpen] = useState(true);
  const [rightRailOpen, setRightRailOpen] = useState(true);

  const triggerAnnotationFlash = (annId: string): void => { setActiveAnnId(annId); setFlashAnnId(annId); };
  useEffect(() => {
    if (!flashAnnId) return;
    const t = window.setTimeout(() => setFlashAnnId((cur) => (cur === flashAnnId ? null : cur)), 2400);
    return () => window.clearTimeout(t);
  }, [flashAnnId]);

  useEffect(() => { void useVaultStore.getState().ensureAllLeavesLoaded(); }, [activeSourceId]);

  const sourceList = useMemo(
    () =>
      [...sources.values()]
        .filter((s) => kindFilter === 'all' || (kindFilter === 'pdf' ? s.kind === 'pdf' : kindFilter === 'web' ? s.kind === 'web' : s.kind !== 'pdf' && s.kind !== 'web'))
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [sources, kindFilter]
  );

  const activeSource = (activeSourceId ? sources.get(activeSourceId) : undefined) ?? sourceList[0] ?? null;

  const activeAnnotations = useMemo<Annotation[]>(() => {
    if (!activeSource) return [];
    return [...(annotationIdsBySource.get(activeSource.id) ?? [])]
      .map((id) => annotations.get(id))
      .filter((a): a is Annotation => Boolean(a))
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  }, [activeSource, annotationIdsBySource, annotations]);

  const leafByAnnotationId = useMemo(() => {
    const map = new Map<string, Leaf>();
    if (!activeSource) return map;
    for (const leaf of leaves.values()) {
      if (leaf.deletedAtHlc !== null) continue;
      if (leaf.sourceAnnotationId && (leaf.sourceId === activeSource.id || !leaf.sourceId)) {
        map.set(leaf.sourceAnnotationId, leaf);
      }
    }
    return map;
  }, [activeSource, leaves]);

  useEffect(() => {
    if (!readingJumpRequest) return;
    if (activeSource && readingJumpRequest.sourceId !== activeSource.id) return;
    if (readingJumpRequest.annotationId) {
      triggerAnnotationFlash(readingJumpRequest.annotationId);
      const ann = useVaultStore.getState().annotations.get(readingJumpRequest.annotationId);
      if (ann && ann.page > 0) {
        setJumpToPage({ page: ann.page, annotationId: ann.id, nonce: readingJumpRequest.nonce });
      }
    } else if (readingJumpRequest.page) {
      const pageAnns = activeAnnotations.filter((a) => a.page === readingJumpRequest.page);
      if (pageAnns.length === 1) triggerAnnotationFlash(pageAnns[0]!.id);
      setJumpToPage({ page: readingJumpRequest.page, nonce: readingJumpRequest.nonce });
    }
  }, [readingJumpRequest, activeSource?.id, activeAnnotations]);

  const handleImportDocument = async (): Promise<void> => {
    if (importingDoc) return;
    setImportingDoc(true);
    try {
      const res = await desktopApi.pickAndImportDocument();
      if (res) commitImportedDocumentToStore(res.blob, res.parsed, { createSource, openSource });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入文档失败');
    } finally {
      setImportingDoc(false);
    }
  };

  const handleImportBibliography = async (): Promise<void> => {
    try { await importBibliographyFileToStore({ openSource }); }
    catch (err) { toast.error(err instanceof Error ? err.message : '导入文献题录失败'); }
  };

  const handleExportBibliography = async (): Promise<void> => {
    const content = serializeBibTeX(sources.values());
    if (!content.trim()) { toast.info('当前书摘库暂无可导出的文献'); return; }
    const res = await desktopApi.exportFile({
      suggestedName: 'cure-references.bib',
      filters: [{ name: 'BibTeX 题录 (.bib)', extensions: ['bib'] }],
      content
    });
    if (res.saved) toast.success('已导出 BibTeX (.bib) 题录库');
  };

  const handleDropDocuments = async (e: React.DragEvent<HTMLDivElement>): Promise<void> => {
    if (!e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    setIsDragOver(false);
    setImportingDoc(true);
    try {
      await importDroppedFilesToReadingHub(e.dataTransfer.files, { createSource, openSource });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入文档失败');
    } finally {
      setImportingDoc(false);
    }
  };

  const handleSend = (ann: Annotation, flowRole: 'aside' | 'body'): void => {
    if (!activeDeskId) {
      toast.error('请先打开或创建一个白板');
      return;
    }
    const res = sendAnnotationToDesk(ann.id, activeDeskId, flowRole);
    if (!res) return;
    toast.success(`已加入当前白板（${flowRole === 'aside' ? '旁注' : '正文'}）`, {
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

  const handleJumpToLeaf = async (leafId: string): Promise<void> => {
    const ok = await jumpToLeafLocation(leafId);
    if (!ok) toast.error('未找到该摘录关联的白板卡片');
  };

  return (
    <div
      className="relative flex h-full w-full overflow-hidden bg-paper"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!isDragOver) setIsDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setIsDragOver(false);
      }}
      onDrop={(e) => void handleDropDocuments(e)}
    >
      {isDragOver && (
        <div
          className="pointer-events-none absolute inset-3 flex items-center justify-center rounded-[var(--radius-lg)] border-2 border-dashed border-[var(--accent-seal)] bg-[var(--surface-overlay)]"
          style={{ zIndex: 'var(--z-popover)' }}
        >
          <div className="flex items-center gap-2 rounded-full bg-paper px-5 py-2.5 text-[13.5px] font-medium text-ink shadow-md">
            <Upload size={16} strokeWidth={1.65} className="text-[var(--accent-seal)]" />
            松开以导入文档到书摘（PDF / Word / EPUB / PPT / Excel / CSV / HTML / Markdown / TXT）
          </div>
        </div>
      )}

      {leftRailOpen && (
        <aside className="flex w-48 shrink-0 flex-col border-r border-[var(--hairline)] bg-shell/60 select-none xl:w-56">
          <div className="flex flex-col gap-2 border-b border-[var(--hairline)] p-3">
            <div className="flex items-center justify-between gap-1">
              <h1 className="truncate text-[14px] font-semibold text-ink">书摘</h1>
              <div className="flex shrink-0 items-center gap-1">
                <span className="cure-tabular text-[12px] text-ink-secondary">{sources.size} 份</span>
                <button
                  type="button" disabled={sources.size === 0} onClick={() => void handleExportBibliography()}
                  aria-label="导出 .bib 题录库" title="导出 .bib 题录库"
                  className="cure-wash inline-flex items-center gap-0.5 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[12px] text-ink-secondary hover:text-ink disabled:opacity-40"
                >
                  <Download size={12} strokeWidth={1.65} /><span>导出 .bib</span>
                </button>
                <button
                  type="button"
                  aria-label="收起资料列表"
                  title="收起资料列表"
                  onClick={() => setLeftRailOpen(false)}
                  className="cure-wash rounded-[var(--radius-xs)] p-0.5 text-ink-muted"
                >
                  <PanelLeftClose size={14} strokeWidth={1.65} />
                </button>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-1">
              <button
                type="button" disabled={importingDoc} onClick={() => void handleImportDocument()}
                className="cure-wash inline-flex items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-1 py-1.5 text-[12px] font-medium whitespace-nowrap text-ink disabled:opacity-50"
              >
                {importingDoc ? <Loader2 size={12} strokeWidth={1.65} className="shrink-0 animate-spin" /> : <FileUp size={12} strokeWidth={1.65} className="shrink-0" />}
                <span>文档</span>
              </button>
              <button
                type="button" onClick={() => void handleImportBibliography()} title="导入 BibTeX (.bib) 或 RIS (.ris) 文献题录"
                className="cure-wash inline-flex items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-1 py-1.5 text-[12px] font-medium whitespace-nowrap text-ink"
              >
                <BookOpen size={12} strokeWidth={1.65} className="shrink-0" /><span>题录</span>
              </button>
              <button
                type="button" onClick={() => setClipModalOpen(true)}
                className="cure-wash inline-flex items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-1 py-1.5 text-[12px] font-medium whitespace-nowrap text-ink"
              >
                <Globe size={12} strokeWidth={1.65} className="shrink-0" /><span>剪藏</span>
              </button>
            </div>
            <div className="flex items-center gap-0.5 rounded-[var(--radius-sm)] bg-sunken p-[3px] text-[12px]">
              {(['all', 'pdf', 'doc', 'web'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={kindFilter === k}
                  onClick={() => setKindFilter(k)}
                  className="flex-1 rounded-[5px] py-0.5 font-medium"
                  style={{
                    backgroundColor: kindFilter === k ? 'var(--surface-paper)' : 'transparent',
                    color: kindFilter === k ? 'var(--ink-primary)' : 'var(--ink-muted)'
                  }}
                >
                  {k === 'all' ? '全部' : k === 'pdf' ? 'PDF' : k === 'doc' ? '文档' : '网页'}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2">
            {sourceList.length === 0 ? (
              <p className="px-2 py-8 text-center text-[12px] text-ink-secondary">
                导入 PDF、Word、EPUB、PPT、Excel、Markdown 等文档或剪藏网页后，可在此阅读、划线高亮并一键加入白板。
              </p>
            ) : (
              <div className="flex flex-col gap-1">
                {sourceList.map((src) => {
                  const isActive = activeSource?.id === src.id;
                  const count = annotationIdsBySource.get(src.id)?.size ?? 0;
                  const badge = getSourceKindBadge(src.kind, src.title);
                  const SrcIcon =
                    src.kind === 'web'
                      ? Globe
                      : src.kind === 'spreadsheet'
                        ? FileSpreadsheet
                        : src.kind === 'slides'
                          ? Presentation
                          : FileText;
                  return (
                    <div
                      key={src.id}
                      className="group cure-wash flex items-start gap-2 rounded-[var(--radius-sm)] px-2.5 py-2"
                      style={{ backgroundColor: isActive ? 'var(--wash-hover)' : undefined }}
                    >
                      <button
                        type="button"
                        onClick={() => { openSource(src.id); setActiveAnnId(null); }}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex items-center gap-1.5">
                          <SrcIcon
                            size={13}
                            strokeWidth={1.65}
                            style={{ color: src.kind === 'pdf' ? 'var(--accent-seal)' : 'var(--accent-indigo)' }}
                            className="shrink-0"
                          />
                          <span className="truncate text-[12.5px] font-medium text-ink">{src.title}</span>
                        </div>
                        <div className="cure-tabular mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-secondary">
                          <span>
                            {src.kind === 'pdf'
                              ? src.pageCount ? `PDF · ${src.pageCount} 页` : 'PDF'
                              : src.kind === 'web'
                                ? src.siteName || '网页'
                                : src.pageCount > 1 ? `${badge} · ${src.pageCount} 页/节` : badge}
                          </span>
                          {count > 0 && <span>· {count} 高亮</span>}
                        </div>
                      </button>
                      <button
                        type="button"
                        aria-label={`删除 ${src.title}`}
                        onClick={() => { deleteSource(src.id); toast('已删除资料及其高亮'); }}
                        className="rounded-[var(--radius-xs)] p-1 text-ink-muted opacity-0 hover:text-[var(--sem-danger)] group-focus-within:opacity-100 group-hover:opacity-100"
                      >
                        <Trash2 size={12} strokeWidth={1.65} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>
      )}

      <div className="relative min-w-0 flex-1 overflow-hidden">
        {!leftRailOpen && (
          <button
            type="button"
            aria-label="展开资料列表"
            title="展开资料列表"
            onClick={() => setLeftRailOpen(true)}
            style={{ position: 'absolute', zIndex: 'var(--z-chrome)' }}
            className="cure-elevated bottom-4 left-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium text-ink"
          >
            <PanelLeftOpen size={13.5} strokeWidth={1.65} />
            资料列表
          </button>
        )}
        {activeSource && !rightRailOpen && (
          <button
            type="button"
            aria-label="展开高亮与摘录"
            title="展开高亮与摘录"
            onClick={() => setRightRailOpen(true)}
            style={{ position: 'absolute', zIndex: 'var(--z-chrome)' }}
            className="cure-elevated cure-tabular bottom-4 right-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium text-ink"
          >
            <PanelRightOpen size={13.5} strokeWidth={1.65} />
            高亮（{activeAnnotations.length}）
          </button>
        )}

        {!activeSource ? (
          <div className="flex h-full flex-col items-center justify-center bg-canvas/45 px-8 text-center">
            <BookOpen size={34} strokeWidth={1.65} className="text-ink-muted" />
            <h2 className="mt-3 text-[17px] font-semibold text-ink">阅读与书摘</h2>
            <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-ink-secondary">
              支持 PDF（双栏智能划词、扫描件自动 OCR、区域框选）、Word（.docx）、EPUB、PowerPoint（.pptx）、Excel（.xlsx / .csv）、HTML、RTF、Markdown 与离线网页剪藏。所有高亮摘录均可一键加入白板并双向跳回。
            </p>
            <div className="mt-5 flex items-center gap-2.5">
              <button
                type="button"
                disabled={importingDoc}
                onClick={() => void handleImportDocument()}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-2 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
              >
                <FileUp size={14} strokeWidth={1.65} />导入文档
              </button>
              <button
                type="button"
                onClick={() => void handleImportBibliography()}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper px-4 py-2 text-[13px] font-medium text-ink"
              >
                <BookOpen size={14} strokeWidth={1.65} />导入题录
              </button>
              <button
                type="button"
                onClick={() => setClipModalOpen(true)}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper px-4 py-2 text-[13px] font-medium text-ink"
              >
                <Globe size={14} strokeWidth={1.65} />离线剪藏网页
              </button>
            </div>
          </div>
        ) : activeSource.kind === 'pdf' ? (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center gap-2 text-ink-muted">
                <Loader2 size={18} strokeWidth={1.65} className="animate-spin" /><span className="text-[13px]">正在初始化 PDF 阅读器…</span>
              </div>
            }
          >
            <PdfReader
              key={activeSource.id}
              source={activeSource}
              annotations={activeAnnotations}
              activeAnnotationId={activeAnnId}
              flashAnnotationId={flashAnnId}
              jumpToPageRequest={jumpToPage}
              onPageCountResolved={(cnt) => updateSource(activeSource.id, { pageCount: cnt })}
              onCreateHighlight={(payload) => {
                const ann = createAnnotation({ sourceId: activeSource.id, ...payload });
                setActiveAnnId(ann.id);
                toast.success(payload.kind === 'pdf_area' ? '已保存图表区域摘录' : '已保存 PDF 高亮');
              }}
              onSelectAnnotation={(id) => setActiveAnnId(id)}
              onJumpToLeaf={(leafId) => void handleJumpToLeaf(leafId)}
            />
          </Suspense>
        ) : (
          <WebArticleReader
            key={activeSource.id}
            source={activeSource}
            annotations={activeAnnotations}
            activeAnnotationId={activeAnnId}
            onCreateHighlight={(payload) => {
              const ann = createAnnotation({
                sourceId: activeSource.id, kind: 'web_text', page: 0,
                quote: payload.quote, anchorPrefix: payload.anchorPrefix, anchorSuffix: payload.anchorSuffix, color: payload.color
              });
              setActiveAnnId(ann.id);
              toast.success('已保存高亮');
            }}
            onSelectAnnotation={(id) => setActiveAnnId(id)}
          />
        )}
      </div>

      {activeSource && rightRailOpen && (
        <ReadingAnnotationRail
          sourceKind={activeSource.kind}
          annotations={activeAnnotations}
          activeAnnotationId={activeAnnId}
          leavesById={leaves}
          leafByAnnotationId={leafByAnnotationId}
          onCloseRail={() => setRightRailOpen(false)}
          onSelectAnnotation={(ann) => {
            triggerAnnotationFlash(ann.id);
            if (ann.page > 0) setJumpToPage({ page: ann.page, annotationId: ann.id, nonce: Date.now() });
          }}
          onUpdateAnnotation={(id, patch) => updateAnnotation(id, patch)}
          onDeleteAnnotation={(id) => deleteAnnotation(id)}
          onRestoreAnnotation={(snap) => {
            const topUndo = undoStack.getSnapshot();
            if (
              topUndo.canUndo &&
              topUndo.undoLabel === '删除高亮批注' &&
              !useVaultStore.getState().annotations.has(snap.id)
            ) {
              undoStack.undo();
              if (useVaultStore.getState().annotations.has(snap.id)) {
                setActiveAnnId(snap.id);
                return;
              }
            }
            const recreated = createAnnotation({
              sourceId: snap.sourceId, kind: snap.kind, page: snap.page, rotation: snap.rotation,
              rects: snap.rects, quote: snap.quote, note: snap.note, color: snap.color,
              anchorPrefix: snap.anchorPrefix, anchorSuffix: snap.anchorSuffix
            });
            if (snap.leafId) updateAnnotation(recreated.id, { leafId: snap.leafId });
            setActiveAnnId(recreated.id);
          }}
          onSendToDesk={handleSend}
          onJumpToLeaf={(leafId) => void handleJumpToLeaf(leafId)}
        />
      )}

      <ReadingWebClipModal
        open={clipModalOpen}
        onClose={() => setClipModalOpen(false)}
        onClipped={(clipped) => {
          const src = createSource({
            kind: 'web', title: clipped.title, url: clipped.url,
            contentHtml: clipped.contentHtml, contentMd: clipped.contentMd,
            excerpt: clipped.excerpt, author: clipped.author, siteName: clipped.siteName
          });
          openSource(src.id);
          toast.success(`已离线剪藏《${src.title}》`);
        }}
      />
    </div>
  );
}
