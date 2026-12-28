import { toast } from 'sonner';
import { classifyFile, formatFileSize, type BlobMeta, type Source } from '@cure/core';
import type { ParsedDocumentPayload } from '../../../../shared/ipc';
import { desktopApi } from '../../store/api';
import { importBibliographyEntriesIntoVault } from '../../store/vault/readingSourceActions';
import { useVaultStore } from '../../store/vaultStore';

export interface ReadingImportCallbacks {
  createSource: ReturnType<typeof useVaultStore.getState>['createSource'];
  openSource: (sourceId: string) => void;
}

export function commitImportedDocumentToStore(
  blob: BlobMeta,
  parsed: ParsedDocumentPayload | null,
  cbs: ReadingImportCallbacks
): Source {
  if (!parsed || parsed.sourceKind === 'pdf') {
    const src = cbs.createSource({
      kind: 'pdf',
      title: blob.filename.replace(/\.pdf$/i, ''),
      blobId: blob.blobId,
      excerpt: formatFileSize(blob.size),
      siteName: blob.filename
    });
    cbs.openSource(src.id);
    toast.success(`已导入 PDF《${src.title}》`);
    return src;
  }
  const src = cbs.createSource({
    kind: parsed.sourceKind,
    title: parsed.title,
    blobId: blob.blobId,
    contentHtml: parsed.contentHtml,
    contentMd: parsed.contentMd,
    excerpt: parsed.excerpt,
    pageCount: parsed.pageCount,
    author: parsed.author,
    siteName: blob.filename
  });
  cbs.openSource(src.id);
  toast.success(`已导入 ${parsed.formatLabel}《${src.title}》`);
  return src;
}

export async function importBibliographyFileToStore(
  cbs: Pick<ReadingImportCallbacks, 'openSource'>
): Promise<void> {
  const picked = await desktopApi.pickAndImportTextFile({
    title: '导入 BibTeX / RIS 文献题录',
    filters: [{ name: 'BibTeX / RIS 题录 (.bib, .ris)', extensions: ['bib', 'ris', 'txt'] }]
  });
  if (!picked) return;
  const res = importBibliographyEntriesIntoVault(picked.content, picked.filename);
  if (res.entries.length === 0) {
    toast.error('未在所选文件中解析到有效的 BibTeX 或 RIS 文献条目');
    return;
  }
  const latest = [...useVaultStore.getState().sources.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt
  )[0];
  if (latest) cbs.openSource(latest.id);
  toast.success(`已导入题录：新增 ${res.created} 篇，匹配更新 ${res.enriched} 篇（可输入 @ 引用）`);
}

export async function importDroppedFilesToReadingHub(
  files: FileList,
  cbs: ReadingImportCallbacks
): Promise<void> {
  for (const file of Array.from(files)) {
    if (file.size > 128 * 1024 * 1024) {
      toast.error(`${file.name} 超过 128 MiB 拖放限制，请点击「导入文档」流式导入`);
      continue;
    }
    const info = classifyFile(file.name, file.type);
    if (!info.canOpenInReadingHub) {
      toast.info(`「${file.name}」为非文档格式，请直接拖放到无限白板作为附件卡片使用`);
      continue;
    }
    const meta = await desktopApi.writeBlobBytes({
      filename: file.name,
      mime: info.mime,
      bytes: new Uint8Array(await file.arrayBuffer())
    });
    const parsed =
      info.sourceKind === 'pdf'
        ? null
        : await desktopApi.parseDocumentBlob({ blobId: meta.blobId, filename: file.name, mime: info.mime });
    commitImportedDocumentToStore(meta, parsed, cbs);
  }
}
