import { useCallback, useEffect, useState, type RefObject } from 'react';
import { toast } from 'sonner';
import {
  classifyFile,
  decodeTextBuffer,
  extractSubDeskTargetId,
  formatFileSize,
  importJsonCanvasToDesk,
  isProbableJsonCanvas,
  normalizeExternalUrl,
  parseVideoEmbedUrl,
  type Folio
} from '@cure/core';
import { desktopApi, isElectronEnv } from '../../store/api';
import { cameraStore } from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import { effectivePlacementHeight, useVaultStore } from '../../store/vaultStore';
import { uint8ToBase64 } from '../../store/ydocHub';
import {
  canPasteInternalCards,
  getRecentCanvasPointerWorld,
  pasteInternalCardsIfMatching
} from './deskClipboard';
import { embedExistingSubDeskPortal } from './subDeskActions';

export const CURE_DRAG_LEAF_MIME = 'application/x-cure-leaf-id';

export function useDeskMediaDrop(
  deskId: string,
  containerRef: RefObject<HTMLDivElement | null>,
  screenToWorld: (clientX: number, clientY: number) => { x: number; y: number }
) {
  const [dragOverlayKind, setDragOverlayKind] = useState<'files' | 'leaf' | null>(null);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);

  const getViewportCenterWorld = useCallback((): { x: number; y: number } => {
    const cam = cameraStore.getState();
    const rect = containerRef.current?.getBoundingClientRect();
    return {
      x: ((rect?.width ?? window.innerWidth) / 2 - cam.x) / cam.zoom,
      y: ((rect?.height ?? window.innerHeight) / 2 - cam.y) / cam.zoom
    };
  }, [containerRef]);

  const importFilesToDesk = useCallback(
    async (files: File[], dropWorld: { x: number; y: number }): Promise<void> => {
      const vs = useVaultStore.getState();
      let cardOffset = 0;

      for (const file of files) {
        const lower = file.name.toLowerCase();
        const info = classifyFile(file.name, file.type);
        const x = Math.round(dropWorld.x - 160 + cardOffset);
        const y = Math.round(dropWorld.y - 40 + cardOffset);
        cardOffset += 28;

        try {
          if (lower.endsWith('.canvas') || lower.endsWith('.json')) {
            if (file.size <= 5 * 1024 * 1024) {
              const rawBytes = new Uint8Array(await file.arrayBuffer());
              const text = decodeTextBuffer(rawBytes);
              if (lower.endsWith('.canvas') || isProbableJsonCanvas(text)) {
                const stem = file.name.replace(/\.(canvas|json)$/i, '').trim() || '导入的白板';
                const bundle = importJsonCanvasToDesk(text, stem);
                const imported = vs.importDeskBundle(bundle);
                toast.success(`已导入白板「${imported.title}」（${bundle.leaves.length} 张卡片）`);
                continue;
              }
            }
          }

          if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
            if (file.size > 5 * 1024 * 1024) {
              toast.error(`${file.name} 超过 5 MiB 文本卡片限制`);
              continue;
            }
            const text = decodeTextBuffer(new Uint8Array(await file.arrayBuffer()));
            const stem = file.name.replace(/\.(md|markdown)$/i, '').trim();
            const initialMd = text.trim() || (stem ? `## ${stem}` : '');
            createLeafOnDesk(deskId, { x, y, initialMd });
            toast.success(`已放入白板卡片「${stem || file.name}」`);
            continue;
          }

          if (file.size > 128 * 1024 * 1024) {
            toast.error(`${file.name} 超过 128 MiB 拖放上限（大 PDF 可在书摘点击「导入文档」流式导入）`);
            continue;
          }
          const rawBuf = await file.arrayBuffer();
          const rawBytes = new Uint8Array(rawBuf);
          const meta = await desktopApi.saveBlobBytes({
            filename: file.name,
            mime: info.mime,
            base64: uint8ToBase64(rawBytes)
          });

          const stem = file.name.replace(/\.[^.]+$/, '').trim() || file.name;

          if (info.assetType === 'image') {
            const created = createLeafOnDesk(deskId, {
              x,
              y,
              width: 340,
              title: stem,
              initialMd: `## ${stem}\n\n> 图片：${file.name}（${formatFileSize(meta.size)}）`,
              plainText: `${stem}\n${file.name}`,
              kind: 'asset',
              tags: ['图片'],
              widgetData: {
                assetType: 'image',
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: info.formatLabel,
                caption: ''
              }
            });
            toast.success(`已放入图片卡片「${stem}」`);
            if (isElectronEnv && info.ext !== 'svg' && info.ext !== 'ico') {
              void desktopApi
                .ocrImageBlob(meta.blobId)
                .then((ocrRes) => {
                  if (ocrRes.ok && ocrRes.text.trim()) {
                    const latest = useVaultStore.getState().leaves.get(created.leaf.id);
                    if (!latest) return;
                    const cap =
                      typeof latest.widgetData.caption === 'string' ? latest.widgetData.caption : '';
                    useVaultStore.getState().updateAssetLeaf(created.leaf.id, {
                      widgetData: { ocrText: ocrRes.text.trim() },
                      plainText: [latest.title, file.name, cap, ocrRes.text.trim()]
                        .filter(Boolean)
                        .join('\n')
                    });
                  }
                })
                .catch(() => {});
            }
          } else if (info.assetType === 'video' || info.assetType === 'audio') {
            createLeafOnDesk(deskId, {
              x,
              y,
              width: info.assetType === 'video' ? 380 : 320,
              title: stem,
              initialMd: `## ${stem}\n\n> ${info.assetType === 'video' ? '视频' : '音频'}：${file.name}（${formatFileSize(meta.size)}）`,
              plainText: `${stem}\n${file.name}`,
              kind: 'asset',
              tags: [info.assetType === 'video' ? '视频' : '音频'],
              widgetData: {
                assetType: info.assetType,
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: info.formatLabel,
                caption: ''
              }
            });
            toast.success(`已放入${info.assetType === 'video' ? '视频' : '音频'}卡片「${stem}」`);
          } else if (info.assetType === 'pdf') {
            const src = vs.createSource({
              kind: 'pdf',
              title: stem,
              blobId: meta.blobId,
              excerpt: formatFileSize(meta.size),
              siteName: file.name
            });
            createLeafOnDesk(deskId, {
              x,
              y,
              width: 320,
              title: src.title,
              initialMd: `## ${src.title}\n\n> PDF 文献：${file.name}（${formatFileSize(meta.size)}）`,
              plainText: `${src.title}\n${file.name}`,
              sourceId: src.id,
              kind: 'asset',
              tags: ['PDF'],
              widgetData: {
                assetType: 'pdf',
                blobId: meta.blobId,
                filename: file.name,
                mime: 'application/pdf',
                size: meta.size,
                ext: '.pdf',
                formatLabel: 'PDF',
                sourceId: src.id,
                caption: ''
              }
            });
            toast.success(`已放入 PDF 卡片「${src.title}」，并同步加入书摘`, {
              action: {
                label: '打开阅读',
                onClick: () => useUiStore.getState().openSource(src.id)
              }
            });
          } else if (info.assetType === 'document' && info.canOpenInReadingHub) {
            const parsed = await desktopApi.parseDocumentBlob({
              blobId: meta.blobId,
              filename: file.name,
              mime: info.mime
            });
            const src = vs.createSource({
              kind: parsed.sourceKind,
              title: parsed.title,
              blobId: meta.blobId,
              contentHtml: parsed.contentHtml,
              contentMd: parsed.contentMd,
              excerpt: parsed.excerpt,
              pageCount: parsed.pageCount,
              author: parsed.author,
              siteName: file.name
            });
            createLeafOnDesk(deskId, {
              x,
              y,
              width: 340,
              title: src.title,
              initialMd: `## ${src.title}\n\n> ${parsed.formatLabel} 文档：${file.name}（${formatFileSize(meta.size)}）\n\n${parsed.excerpt}`,
              plainText: `${src.title}\n${file.name}\n${parsed.plainText.slice(0, 4000)}`,
              sourceId: src.id,
              kind: 'asset',
              tags: [parsed.formatLabel],
              widgetData: {
                assetType: 'document',
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: parsed.formatLabel,
                pageCount: parsed.pageCount,
                sourceId: src.id,
                previewText: parsed.excerpt,
                caption: ''
              }
            });
            toast.success(`已放入 ${parsed.formatLabel} 卡片「${src.title}」，并同步加入书摘`, {
              action: {
                label: '打开阅读',
                onClick: () => useUiStore.getState().openSource(src.id)
              }
            });
          } else if (info.assetType === 'code') {
            const fullText = decodeTextBuffer(rawBytes);
            const preview = fullText.slice(0, 12000);
            createLeafOnDesk(deskId, {
              x,
              y,
              width: 380,
              title: file.name,
              initialMd: `## ${file.name}\n\n\`\`\`${info.language || ''}\n${preview.slice(0, 2000)}\n\`\`\``,
              plainText: `${file.name}\n${preview.slice(0, 4000)}`,
              kind: 'asset',
              tags: ['代码', (info.language || info.formatLabel).toUpperCase()],
              widgetData: {
                assetType: 'code',
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: info.formatLabel,
                language: info.language || info.formatLabel.toLowerCase(),
                previewText: preview,
                caption: ''
              }
            });
            toast.success(`已放入代码卡片「${file.name}」`);
          } else {
            createLeafOnDesk(deskId, {
              x,
              y,
              width: 300,
              title: file.name,
              initialMd: `## ${file.name}\n\n> 附件：${file.name}（${formatFileSize(meta.size)}）`,
              plainText: `${file.name}\n${info.formatLabel}`,
              kind: 'asset',
              tags: ['附件'],
              widgetData: {
                assetType: 'file',
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: info.formatLabel,
                caption: ''
              }
            });
            toast.success(`已放入文件卡片「${file.name}」`);
          }
        } catch (err) {
          toast.error(`导入 ${file.name} 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
    [createLeafOnDesk, deskId]
  );

  const insertUrlToDesk = useCallback(
    (rawUrl: string, worldPos: { x: number; y: number }): void => {
      const normalized = normalizeExternalUrl(rawUrl);
      if (!normalized) {
        toast.error('链接格式无效');
        return;
      }
      const videoEmbed = parseVideoEmbedUrl(normalized);
      const width = videoEmbed ? 420 : 320;
      const created = createLeafOnDesk(deskId, {
        x: Math.round(worldPos.x - width / 2),
        y: Math.round(worldPos.y - (videoEmbed ? 120 : 45)),
        width,
        title: normalized,
        initialMd: `## ${normalized}\n\n[${normalized}](${normalized})`,
        plainText: normalized,
        kind: 'asset',
        tags: [videoEmbed ? '视频' : '链接'],
        widgetData: {
          assetType: 'bookmark',
          url: normalized,
          formatLabel: videoEmbed ? videoEmbed.label : 'LINK',
          previewText: '',
          caption: ''
        }
      });
      toast.success(videoEmbed ? `已放入 ${videoEmbed.label} 视频卡片` : '已放入网页链接卡片');
      if (isElectronEnv && videoEmbed?.provider !== 'direct') {
        void desktopApi
          .clipWebUrl(normalized)
          .then((clipped) => {
            if (!clipped.title) return;
            useVaultStore.getState().updateAssetLeaf(created.leaf.id, {
              title: clipped.title,
              plainText: `${clipped.title}\n${normalized}\n${clipped.excerpt}`,
              contentMd: `## ${clipped.title}\n\n[${clipped.title}](${normalized})\n\n${clipped.excerpt}`,
              widgetData: { previewText: clipped.excerpt }
            });
          })
          .catch(() => {});
      }
    },
    [createLeafOnDesk, deskId]
  );

  const handleDragOverFiles = useCallback(
    (e: React.DragEvent<HTMLDivElement>): void => {
      const types = e.dataTransfer.types;
      const isLeafDrag = types.includes(CURE_DRAG_LEAF_MIME);
      if (!isLeafDrag && !types.includes('Files') && !types.includes('text/uri-list')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      const nextKind = isLeafDrag ? 'leaf' : 'files';
      if (dragOverlayKind !== nextKind) setDragOverlayKind(nextKind);
    },
    [dragOverlayKind]
  );

  const handleDragLeaveFiles = useCallback(
    (e: React.DragEvent<HTMLDivElement>): void => {
      if (!containerRef.current?.contains(e.relatedTarget as Node | null)) {
        setDragOverlayKind(null);
      }
    },
    [containerRef]
  );

  const handleDropFiles = useCallback(
    async (e: React.DragEvent<HTMLDivElement>): Promise<void> => {
      const dt = e.dataTransfer;
      const droppedLeafId = dt.getData(CURE_DRAG_LEAF_MIME)?.trim();
      if (droppedLeafId) {
        e.preventDefault();
        setDragOverlayKind(null);
        const vs = useVaultStore.getState();
        const world = screenToWorld(e.clientX, e.clientY);
        const droppedLeaf = vs.leaves.get(droppedLeafId);
        const portalTargetDeskId = extractSubDeskTargetId(droppedLeaf);
        const placed = portalTargetDeskId
          ? await embedExistingSubDeskPortal({
              hostDeskId: deskId,
              targetDeskId: portalTargetDeskId,
              x: Math.round(world.x - 156),
              y: Math.round(world.y - 72)
            })
          : vs.placeExistingLeafOnDesk(
              deskId,
              droppedLeafId,
              Math.round(world.x - 150),
              Math.round(world.y - 48)
            );
        if (placed) {
          const cx = placed.x + placed.width / 2;
          const cy = placed.y + effectivePlacementHeight(placed) / 2;
          const enclosing = [...(vs.folioIdsByDesk.get(deskId) ?? [])]
            .map((fid) => vs.folios.get(fid))
            .filter((f): f is Folio => Boolean(f && !f.isCollapsed))
            .sort((a, b) => a.width * a.height - b.width * b.height)
            .find((f) => cx >= f.x && cx <= f.x + f.width && cy >= f.y && cy <= f.y + f.height);
          if (enclosing) {
            vs.updatePlacement(placed.id, { folioId: enclosing.id });
          }
          useUiStore.getState().selectSinglePlacement(placed.id);
          if (!portalTargetDeskId) {
            const leafTitle = droppedLeaf?.title || '卡片';
            toast.success(`已将「${leafTitle}」放入当前白板`);
          }
        }
        return;
      }

      if (dt.files && dt.files.length > 0) {
        e.preventDefault();
        setDragOverlayKind(null);
        await importFilesToDesk(Array.from(dt.files), screenToWorld(e.clientX, e.clientY));
        return;
      }
      const droppedUrl = (dt.getData('text/uri-list') || dt.getData('text/plain') || '').trim();
      if (/^https?:\/\/\S+$/i.test(droppedUrl)) {
        e.preventDefault();
        setDragOverlayKind(null);
        insertUrlToDesk(droppedUrl, screenToWorld(e.clientX, e.clientY));
      }
    },
    [deskId, importFilesToDesk, insertUrlToDesk, screenToWorld]
  );

  useEffect(() => {
    const onPaste = (e: ClipboardEvent): void => {
      const ui = useUiStore.getState();
      if (ui.page !== 'desk' || ui.settingsOpen || ui.commandPaletteOpen || ui.focusingPlacementId) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          target.closest('[contenteditable="true"]'))
      ) {
        return;
      }
      const cd = e.clipboardData;
      if (!cd) return;

      const pastedFiles: File[] = [];
      if (cd.files && cd.files.length > 0) {
        pastedFiles.push(...Array.from(cd.files));
      } else if (cd.items) {
        for (const item of Array.from(cd.items)) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) pastedFiles.push(f);
          }
        }
      }

      const targetWorld = getRecentCanvasPointerWorld(deskId) ?? getViewportCenterWorld();

      if (pastedFiles.length > 0) {
        e.preventDefault();
        const namedFiles = pastedFiles.map((f, idx) => {
          if (f.name && f.name !== 'image.png') return f;
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const ext = f.type === 'image/jpeg' ? 'jpg' : f.type === 'image/webp' ? 'webp' : 'png';
          return new File([f], `剪贴板图片-${stamp}${idx > 0 ? `-${idx + 1}` : ''}.${ext}`, {
            type: f.type || 'image/png'
          });
        });
        void importFilesToDesk(namedFiles, targetWorld);
        return;
      }

      const rawText = cd.getData('text/plain') || '';
      if (canPasteInternalCards(rawText)) {
        e.preventDefault();
        void pasteInternalCardsIfMatching(deskId, {
          mode: 'clone',
          pastedText: rawText,
          anchorWorld: targetWorld
        });
        return;
      }

      const pastedText = rawText.trim();
      if (/^https?:\/\/\S+$/i.test(pastedText)) {
        e.preventDefault();
        insertUrlToDesk(pastedText, targetWorld);
        return;
      }
      if (pastedText.length > 0) {
        e.preventDefault();
        createLeafOnDesk(deskId, {
          x: Math.round(targetWorld.x - 150),
          y: Math.round(targetWorld.y - 40),
          initialMd: pastedText,
          focus: false
        });
        toast.success('已粘贴文本为白板卡片');
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [createLeafOnDesk, deskId, getViewportCenterWorld, importFilesToDesk, insertUrlToDesk]);

  return {
    dragOverlayKind,
    getViewportCenterWorld,
    importFilesToDesk,
    insertUrlToDesk,
    handleDragOverFiles,
    handleDragLeaveFiles,
    handleDropFiles
  };
}
