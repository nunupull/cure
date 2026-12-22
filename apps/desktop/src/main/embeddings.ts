/**
 * Local-only SQLite embedding indexer for E2EE-compatible hybrid search.
 *
 * Embedding vectors are computed strictly on the desktop client via the user's
 * configured OpenAI-compatible `/embeddings` endpoint (remote BYOK or local
 * runtime such as Ollama / LM Studio) and persisted in `leaf_embeddings` inside
 * the local SQLite database. Vectors are never synced to the remote server.
 */

import crypto from 'node:crypto';
import {
  bytesToFloat32,
  cosineSimilarity,
  float32ToBytes,
  normalizeVector,
  prepareEmbeddingText
} from '@cure/core';
import type { SqlitePool } from './db/pool';
import type { AiConfigPayload } from '../shared/ipc';

const SEMANTIC_MIN_SCORE = 0.15;
const BATCH_REQUEST_TIMEOUT_MS = 20_000;

export interface EmbeddingIndexStatus {
  enabled: boolean;
  model: string;
  indexed: number;
  total: number;
  indexing: boolean;
  lastError: string | null;
}

function isLocalEndpoint(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function hashContent(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Requests dense embedding vectors from an OpenAI-compatible `/embeddings` endpoint
 * and returns them sorted by response `index` and L2-normalized as `Float32Array[]`.
 */
export async function requestEmbeddings(
  cfg: Pick<AiConfigPayload, 'baseUrl' | 'apiKey' | 'embeddingModel'>,
  inputs: string[],
  timeoutMs = 15_000
): Promise<Float32Array[]> {
  if (inputs.length === 0) return [];

  const model = cfg.embeddingModel?.trim() ?? '';
  if (!model) {
    throw new Error('Embedding model is not configured.');
  }

  const baseUrl = cfg.baseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('Embedding base URL is not configured.');
  }

  const endpoint = `${baseUrl}/embeddings`;
  const apiKey = cfg.apiKey.trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  timer.unref?.();

  let rawPayload: unknown;
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify({ model, input: inputs }),
      signal: controller.signal
    });

    if (!resp.ok) {
      const errText = (await resp.text()).slice(0, 400);
      throw new Error(`Embedding endpoint returned HTTP ${resp.status}: ${errText}`);
    }

    rawPayload = await resp.json();
  } finally {
    clearTimeout(timer);
  }

  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error('Embedding endpoint returned a non-object JSON payload.');
  }

  const data = (rawPayload as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    throw new Error('Embedding endpoint response is missing a data array.');
  }
  if (data.length !== inputs.length) {
    throw new Error(`Embedding count mismatch: expected ${inputs.length}, received ${data.length}.`);
  }

  const parsed: Array<{ index: number; embedding: number[] }> = [];
  for (let i = 0; i < data.length; i++) {
    const entry = data[i];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Embedding response item at position ${i} is invalid.`);
    }
    const record = entry as { index?: unknown; embedding?: unknown };
    if (typeof record.index !== 'number' || !Number.isInteger(record.index) || record.index < 0) {
      throw new Error(`Embedding response item at position ${i} has an invalid index.`);
    }
    if (!Array.isArray(record.embedding) || record.embedding.length === 0) {
      throw new Error(`Embedding response item ${record.index} is missing a non-empty vector.`);
    }
    const vec: number[] = new Array<number>(record.embedding.length);
    for (let j = 0; j < record.embedding.length; j++) {
      const val: unknown = record.embedding[j];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new Error(`Embedding response item ${record.index} contains a non-finite value.`);
      }
      vec[j] = val;
    }
    parsed.push({ index: record.index, embedding: vec });
  }

  parsed.sort((a, b) => a.index - b.index);

  const expectedDims = parsed[0]?.embedding.length ?? 0;
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || item.index !== i) {
      throw new Error('Embedding response indices are not contiguous from 0.');
    }
    if (item.embedding.length !== expectedDims) {
      throw new Error(
        `Embedding dimension mismatch at index ${i}: expected ${expectedDims}, received ${item.embedding.length}.`
      );
    }
  }

  return parsed.map((item) => normalizeVector(item.embedding));
}

interface LeafJoinRow {
  id: string;
  title: string;
  plain_text: string;
  emb_model: string | null;
  emb_hash: string | null;
}

interface EmbeddingRow {
  leaf_id: string;
  dims: number;
  vector_blob: Uint8Array;
}

interface CountRow {
  cnt: number;
}

export class LocalEmbeddingIndexer {
  private readonly getPool: () => SqlitePool;
  private readonly getConfig: () => AiConfigPayload;
  private indexing = false;
  private rerunNeeded = false;
  private lastError: string | null = null;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;

  constructor(getPool: () => SqlitePool, getConfig: () => AiConfigPayload) {
    this.getPool = getPool;
    this.getConfig = getConfig;
  }

  private getActiveModel(cfg: AiConfigPayload = this.getConfig()): string {
    return cfg.embeddingModel?.trim() ?? '';
  }

  private isConfigEnabled(cfg: AiConfigPayload): boolean {
    return Boolean(cfg.embeddingModel?.trim()) && (Boolean(cfg.apiKey.trim()) || isLocalEndpoint(cfg.baseUrl));
  }

  private isContextCurrent(generation: number, pool: SqlitePool, model: string): boolean {
    if (this.generation !== generation) return false;
    try {
      const cfg = this.getConfig();
      return this.getPool() === pool && this.isConfigEnabled(cfg) && this.getActiveModel(cfg) === model;
    } catch {
      return false;
    }
  }

  isEnabled(): boolean {
    return this.isConfigEnabled(this.getConfig());
  }

  async getStatus(): Promise<EmbeddingIndexStatus> {
    const cfg = this.getConfig();
    const model = this.getActiveModel(cfg);
    const enabled = this.isConfigEnabled(cfg);
    const pool = this.getPool();

    const totalRows = await pool.query<CountRow>(
      'SELECT COUNT(*) AS cnt FROM leaves WHERE deleted_at_hlc IS NULL'
    );
    const total = Number(totalRows[0]?.cnt ?? 0);

    let indexed = 0;
    if (model) {
      const indexedRows = await pool.query<CountRow>(
        `SELECT COUNT(*) AS cnt
           FROM leaf_embeddings e
           JOIN leaves l ON l.id = e.leaf_id
          WHERE e.model = ? AND l.deleted_at_hlc IS NULL`,
        [model]
      );
      indexed = Number(indexedRows[0]?.cnt ?? 0);
    }

    return {
      enabled,
      model,
      indexed,
      total,
      indexing: this.indexing,
      lastError: this.lastError
    };
  }

  async indexDirtyLeaves(batchSize = 16): Promise<{ indexed: number; skipped: number; error?: string }> {
    if (this.indexing) {
      this.rerunNeeded = true;
      return { indexed: 0, skipped: 0 };
    }

    const cfg = this.getConfig();
    const activeModel = this.getActiveModel(cfg);
    if (!this.isConfigEnabled(cfg) || !activeModel) {
      return { indexed: 0, skipped: 0 };
    }

    const generation = this.generation;

    const safeBatchSize = Math.max(1, Math.floor(batchSize));
    let indexed = 0;
    let skipped = 0;

    this.indexing = true;
    try {
      const pool = this.getPool();

      const rows = await pool.query<LeafJoinRow>(
        `SELECT l.id, l.title, l.plain_text, e.model AS emb_model, e.content_hash AS emb_hash
           FROM leaves l
           LEFT JOIN leaf_embeddings e ON e.leaf_id = l.id
          WHERE l.deleted_at_hlc IS NULL`
      );

      const dirty: Array<{ leafId: string; text: string; contentHash: string }> = [];
      const emptyStaleLeafIds: string[] = [];

      for (const row of rows) {
        const text = prepareEmbeddingText(String(row.title ?? ''), String(row.plain_text ?? ''));
        if (!text) {
          skipped++;
          if (row.emb_model !== null) {
            emptyStaleLeafIds.push(row.id);
          }
          continue;
        }
        const contentHash = hashContent(text);
        if (row.emb_model === activeModel && row.emb_hash === contentHash) {
          skipped++;
          continue;
        }
        dirty.push({ leafId: row.id, text, contentHash });
      }

      if (!this.isContextCurrent(generation, pool, activeModel)) {
        return { indexed, skipped };
      }

      // Prune rows belonging to soft-deleted, missing, or newly emptied leaves first.
      const pruneStatements: Array<{ sql: string; params?: unknown[] }> = [
        {
          sql: `DELETE FROM leaf_embeddings
                 WHERE leaf_id IN (SELECT id FROM leaves WHERE deleted_at_hlc IS NOT NULL)
                    OR leaf_id NOT IN (SELECT id FROM leaves)`
        }
      ];
      for (const leafId of emptyStaleLeafIds) {
        pruneStatements.push({
          sql: 'DELETE FROM leaf_embeddings WHERE leaf_id = ?',
          params: [leafId]
        });
      }
      await pool.execute(pruneStatements);

      for (let offset = 0; offset < dirty.length; offset += safeBatchSize) {
        if (!this.isContextCurrent(generation, pool, activeModel)) {
          return { indexed, skipped };
        }

        const chunk = dirty.slice(offset, offset + safeBatchSize);
        const vectors = await requestEmbeddings(
          cfg,
          chunk.map((item) => item.text),
          BATCH_REQUEST_TIMEOUT_MS
        );

        if (!this.isContextCurrent(generation, pool, activeModel)) {
          return { indexed, skipped };
        }

        const now = Date.now();
        const statements: Array<{ sql: string; params: unknown[] }> = [];
        for (let i = 0; i < chunk.length; i++) {
          const item = chunk[i];
          const vec = vectors[i];
          if (!item || !vec) continue;
          statements.push({
            sql: `INSERT INTO leaf_embeddings (leaf_id, model, dims, content_hash, vector_blob, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(leaf_id) DO UPDATE SET
                    model = excluded.model,
                    dims = excluded.dims,
                    content_hash = excluded.content_hash,
                    vector_blob = excluded.vector_blob,
                    updated_at = excluded.updated_at`,
            params: [
              item.leafId,
              activeModel,
              vec.length,
              item.contentHash,
              Buffer.from(float32ToBytes(vec)),
              now
            ]
          });
        }

        if (statements.length > 0) {
          await pool.execute(statements);
          indexed += statements.length;
        }
      }

      if (!this.isContextCurrent(generation, pool, activeModel)) {
        return { indexed, skipped };
      }

      // Remove stale rows produced by previously active embedding models or leaves deleted mid-run.
      await pool.run(
        `DELETE FROM leaf_embeddings
          WHERE model != ?
             OR leaf_id IN (SELECT id FROM leaves WHERE deleted_at_hlc IS NOT NULL)
             OR leaf_id NOT IN (SELECT id FROM leaves)`,
        [activeModel]
      );

      this.lastError = null;
      return { indexed, skipped };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      return { indexed, skipped, error: message };
    } finally {
      this.indexing = false;
      if (this.rerunNeeded) {
        this.rerunNeeded = false;
        this.scheduleBackgroundIndex(0);
      }
    }
  }

  async searchSemantic(
    query: string,
    limit = 30,
    timeoutMs = 1500
  ): Promise<Array<{ leafId: string; score: number }>> {
    const trimmed = query.trim();
    const maxResults = Math.floor(limit);
    if (!trimmed || maxResults <= 0) return [];

    const cfg = this.getConfig();
    const activeModel = this.getActiveModel(cfg);
    if (!this.isConfigEnabled(cfg) || !activeModel) return [];

    const generation = this.generation;

    let pool: SqlitePool;
    try {
      pool = this.getPool();
    } catch {
      return [];
    }

    let existingCount = 0;
    try {
      const countRows = await pool.query<CountRow>(
        `SELECT COUNT(*) AS cnt
           FROM leaf_embeddings e
           JOIN leaves l ON l.id = e.leaf_id
          WHERE e.model = ? AND l.deleted_at_hlc IS NULL`,
        [activeModel]
      );
      existingCount = Number(countRows[0]?.cnt ?? 0);
    } catch {
      return [];
    }
    if (existingCount === 0) return [];

    let queryVector: Float32Array | undefined;
    try {
      const vectors = await requestEmbeddings(cfg, [trimmed], timeoutMs);
      queryVector = vectors[0];
    } catch {
      return [];
    }
    if (!queryVector || queryVector.length === 0) return [];

    if (!this.isContextCurrent(generation, pool, activeModel)) return [];

    let rows: EmbeddingRow[];
    try {
      rows = await pool.query<EmbeddingRow>(
        `SELECT e.leaf_id, e.dims, e.vector_blob
           FROM leaf_embeddings e
           JOIN leaves l ON l.id = e.leaf_id
          WHERE e.model = ? AND l.deleted_at_hlc IS NULL`,
        [activeModel]
      );
    } catch {
      return [];
    }

    const scored: Array<{ leafId: string; score: number }> = [];
    for (const row of rows) {
      if (!(row.vector_blob instanceof Uint8Array)) continue;
      const dims = Number(row.dims);
      if (dims !== queryVector.length) continue;
      if (row.vector_blob.byteLength !== dims * Float32Array.BYTES_PER_ELEMENT) continue;
      const score = cosineSimilarity(queryVector, bytesToFloat32(row.vector_blob));
      if (score > SEMANTIC_MIN_SCORE) {
        scored.push({ leafId: row.leaf_id, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.leafId < b.leafId ? -1 : a.leafId > b.leafId ? 1 : 0;
    });

    return scored.slice(0, maxResults);
  }

  scheduleBackgroundIndex(delayMs = 1500): void {
    if (!this.isEnabled()) return;
    if (this.pendingTimer !== null) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      if (!this.isEnabled()) return;
      void this.indexDirtyLeaves().catch(() => {
        // Errors are recorded in lastError inside indexDirtyLeaves.
      });
    }, Math.max(0, delayMs));
    this.pendingTimer.unref?.();
  }

  dispose(): void {
    this.generation++;
    this.rerunNeeded = false;
    if (this.pendingTimer !== null) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }
}
