/**
 * Extra LAN endpoints for Cure Mobile:
 * - POST /api/mobile/journal: get or create today's Daily Journal (`daybook_date`) leaf with Yjs sync
 * - GET  /api/mobile/preview: extract reflowable page text / parsed document HTML for mobile reading & quote extraction
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyFile,
  markdownToPlainText,
  parseLeafAssetData,
  tokenizeForFts
} from '@cure/core';
import type { SqlitePool } from './db/pool';
import { parseDocumentBuffer } from './docParser';
import { buildMarkdownYjsUpdate } from './yjsReconcile';

export interface MobilePreviewPage {
  page: number;
  title?: string;
  text: string;
}

export interface MobilePreviewPayload {
  ok: boolean;
  title: string;
  formatLabel: string;
  sourceId: string | null;
  blobId: string | null;
  url: string | null;
  pages: MobilePreviewPage[];
  html?: string;
}

export async function ensureMobileJournalLeaf(params: {
  db: SqlitePool;
  dateIso: string;
  tickHlc: () => Promise<string>;
  emitFieldOps: (
    entityType: string,
    entityId: string,
    fields: Record<string, unknown>
  ) => Promise<Array<{ sql: string; params: unknown[] }>>;
  notifyAll: () => void;
}): Promise<{ leafId: string; created: boolean }> {
  const { db, dateIso, tickHlc, emitFieldOps, notifyAll } = params;
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(dateIso)
    ? dateIso
    : new Date().toISOString().slice(0, 10);

  const existing = await db.queryOnWriter<{ id: string }>(
    'SELECT id FROM leaves WHERE daybook_date = ? AND deleted_at_hlc IS NULL LIMIT 1',
    [cleanDate]
  );
  if (existing[0]?.id) {
    return { leafId: existing[0].id, created: false };
  }

  const leafId = `daybook-${cleanDate}`;
  const now = Date.now();
  const title = `${cleanDate} 日记`;
  const contentMd = `## ${title}\n\n`;
  const plainText = markdownToPlainText(contentMd);
  const yjsDelta = buildMarkdownYjsUpdate([], contentMd);
  const yjsHlc = await tickHlc();
  const yjsOpId = crypto.randomUUID();

  await db.execute([
    {
      sql: `INSERT OR IGNORE INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
            VALUES (?, ?, ?, ?, '[]', 'note', NULL, NULL, NULL, ?, 'user', 'note', '', '{}', ?, ?, NULL)`,
      params: [leafId, title, plainText, contentMd, cleanDate, now, now]
    },
    {
      sql: 'INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
      params: [leafId, Buffer.from(yjsDelta), yjsOpId, now]
    },
    {
      sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
            VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`,
      params: [yjsOpId, yjsHlc, leafId, Buffer.from(yjsDelta), now]
    },
    {
      sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
      params: [leafId, tokenizeForFts(title), tokenizeForFts(plainText)]
    },
    ...(await emitFieldOps('leaf', leafId, {
      title,
      plainText,
      contentMd,
      tags: [],
      status: 'note',
      daybookDate: cleanDate,
      kind: 'note',
      createdAt: now,
      updatedAt: now
    }))
  ]);

  notifyAll();
  return { leafId, created: true };
}

export async function buildMobileDocumentPreview(params: {
  db: SqlitePool;
  blobsDir: string;
  leafId?: string;
  sourceId?: string;
}): Promise<MobilePreviewPayload> {
  const { db, blobsDir, leafId } = params;
  let sourceId = params.sourceId?.trim() || null;
  let blobId: string | null = null;
  let filename = '';
  let mime = '';
  let title = '文档预览';
  let formatLabel = '文档';
  let url: string | null = null;

  if (leafId) {
    const leafRows = await db.query<Record<string, unknown>>(
      'SELECT title, kind, source_id, widget_data_json, content_md FROM leaves WHERE id = ? AND deleted_at_hlc IS NULL LIMIT 1',
      [leafId]
    );
    const row = leafRows[0];
    if (row) {
      title = String(row.title || title);
      if (row.source_id && !sourceId) sourceId = String(row.source_id);
      if (row.kind === 'asset' && typeof row.widget_data_json === 'string') {
        try {
          const asset = parseLeafAssetData(JSON.parse(row.widget_data_json));
          if (asset) {
            blobId = asset.blobId ?? null;
            filename = asset.filename ?? '';
            mime = asset.mime ?? '';
            url = asset.url ?? null;
            formatLabel = asset.formatLabel ?? formatLabel;
          }
        } catch {
          // ignore
        }
      }
    }
  }

  // 1. If linked to a Reading Hub source (PDF with indexed pages / OCR, web clip, or parsed document)
  if (sourceId) {
    const srcRows = await db.query<Record<string, unknown>>(
      'SELECT * FROM sources WHERE id = ? AND deleted_at_hlc IS NULL LIMIT 1',
      [sourceId]
    );
    const src = srcRows[0];
    if (src) {
      title = String(src.title || title);
      formatLabel = String(src.kind || formatLabel).toUpperCase();
      blobId = src.blob_id ? String(src.blob_id) : blobId;
      url = src.url ? String(src.url) : url;

      const pageRows = await db.query<{ page: number; text: string }>(
        'SELECT page, text FROM source_page_ocr WHERE source_id = ? ORDER BY page ASC LIMIT 120',
        [sourceId]
      );
      const nonEmptyOcrPages = pageRows
        .filter((p) => String(p.text ?? '').trim().length > 0)
        .map((p) => ({ page: Number(p.page), text: String(p.text) }));
      if (nonEmptyOcrPages.length > 0) {
        return {
          ok: true,
          title,
          formatLabel,
          sourceId,
          blobId,
          url,
          pages: nonEmptyOcrPages
        };
      }
      const contentHtml = String(src.content_html ?? '').trim();
      const contentMd = String(src.content_md ?? '').trim();
      if (contentHtml || contentMd) {
        const bodyText = markdownToPlainText(contentMd || String(src.excerpt ?? '')).trim();
        return {
          ok: true,
          title,
          formatLabel,
          sourceId,
          blobId,
          url,
          ...(contentHtml ? { html: contentHtml } : {}),
          pages: bodyText ? [{ page: 1, text: bodyText }] : []
        };
      }
      const excerpt = String(src.excerpt ?? '').trim();
      if (excerpt && !blobId) {
        return {
          ok: true,
          title,
          formatLabel,
          sourceId,
          blobId,
          url,
          pages: [{ page: 1, text: excerpt }]
        };
      }
    }
  }

  // 2. If pointing to a local blob (DOCX, PPTX, XLSX, EPUB, MD, HTML, RTF, TXT, code)
  if (blobId && /^[a-f0-9]{64}$/i.test(blobId)) {
    const blobRows = await db.query<{ filename: string; mime: string }>(
      'SELECT filename, mime FROM blobs WHERE blob_id = ? LIMIT 1',
      [blobId]
    );
    if (blobRows[0]) {
      filename = filename || blobRows[0].filename;
      mime = mime || blobRows[0].mime;
    }
    const filePath = path.join(blobsDir, blobId);
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      const info = classifyFile(filename || 'file.txt', mime);
      formatLabel = info.formatLabel || formatLabel;
      if (
        stat.isFile() &&
        stat.size <= 64 * 1024 * 1024 &&
        info.ext !== 'pdf' &&
        info.assetType !== 'image' &&
        info.assetType !== 'video' &&
        info.assetType !== 'audio'
      ) {
        try {
          const buf = fs.readFileSync(filePath);
          const parsed = await parseDocumentBuffer({
            buffer: buf,
            filename: filename || 'document.txt',
            mime
          });
          return {
            ok: true,
            title: parsed.title || title,
            formatLabel: parsed.formatLabel || formatLabel,
            sourceId,
            blobId,
            url,
            html: parsed.contentHtml,
            pages: parsed.plainText
              ? [{ page: 1, text: parsed.plainText }]
              : []
          };
        } catch {
          // fallback below
        }
      }
    }
  }

  return {
    ok: true,
    title,
    formatLabel,
    sourceId,
    blobId,
    url,
    pages: []
  };
}
