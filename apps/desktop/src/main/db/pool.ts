import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import path from 'node:path';

/**
 * Node `worker_threads` inside packaged Electron builds cannot boot worker entrypoints
 * directly from inside a packed `app.asar` archive when sibling Rollup chunks are imported.
 * When `electron-builder` unpacks `out/main/dbWorker.js` into `app.asar.unpacked`, rewrite
 * the `app.asar` segment automatically while falling back cleanly in dev/Vitest.
 */
export function resolveWorkerScriptPath(
  defaultPath = path.join(__dirname, 'dbWorker.js'),
  existsSync: (candidate: string) => boolean = fs.existsSync
): string {
  if (/app\.asar[\\/]/i.test(defaultPath)) {
    const unpackedCandidate = defaultPath.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
    if (existsSync(unpackedCandidate)) {
      return unpackedCandidate;
    }
  }
  return defaultPath;
}

interface PendingJob {
  id: number;
  payload: Record<string, unknown>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  role: 'reader' | 'writer';
  worker: Worker;
  busy: PendingJob | null;
}

/**
 * 2 Reader + 1 Writer SQLite WAL worker_threads pool with automatic respawn
 * and coordinated shutdown across every worker handle.
 */
export class SqlitePool {
  private readonly workerScript: string;
  private readonly dbPath: string;
  private writer: WorkerSlot | null = null;
  private readers: WorkerSlot[] = [];
  private readQueue: PendingJob[] = [];
  private writeQueue: PendingJob[] = [];
  private nextId = 1;
  private closing = false;
  private closed = false;

  constructor(dbPath: string, workerScript?: string) {
    this.dbPath = dbPath;
    this.workerScript = resolveWorkerScriptPath(workerScript);
  }

  private spawn(role: 'reader' | 'writer'): WorkerSlot {
    const worker = new Worker(this.workerScript, {
      workerData: { role, dbPath: this.dbPath }
    });
    const slot: WorkerSlot = { role, worker, busy: null };

    worker.on('message', (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const job = slot.busy;
      if (!job || job.id !== msg.id) return;
      slot.busy = null;
      if (msg.ok) job.resolve(msg.result);
      else job.reject(new Error(msg.error ?? 'SQLite worker error'));
      this.pump();
    });

    worker.on('exit', (code) => {
      if (slot.busy) {
        slot.busy.reject(new Error(`SQLite ${role} worker exited unexpectedly (code ${code})`));
        slot.busy = null;
      }
      if (this.closed || this.closing) return;
      if (role === 'writer') {
        this.writer = this.spawn('writer');
      } else {
        const idx = this.readers.indexOf(slot);
        if (idx !== -1) this.readers[idx] = this.spawn('reader');
      }
      this.pump();
    });

    worker.on('error', (err) => {
      if (slot.busy) {
        slot.busy.reject(err);
        slot.busy = null;
      }
    });

    return slot;
  }

  private sendDirect(slot: WorkerSlot, payload: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const job: PendingJob = { id: this.nextId++, payload, resolve, reject };
      slot.busy = job;
      slot.worker.postMessage({ id: job.id, ...payload });
    });
  }

  async open(): Promise<void> {
    this.closing = false;
    this.closed = false;
    try {
      this.writer = this.spawn('writer');
      // Writer must finish creating DB, setting WAL, and running migrations before readers attach
      await this.sendDirect(this.writer, { op: 'open' });
      this.readers = [this.spawn('reader'), this.spawn('reader')];
      await Promise.all(this.readers.map((r) => this.sendDirect(r, { op: 'open' })));
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private enqueue(role: 'reader' | 'writer', payload: Record<string, unknown>): Promise<unknown> {
    if (this.closed || this.closing) {
      return Promise.reject(new Error('SqlitePool is closed'));
    }
    return new Promise((resolve, reject) => {
      const job: PendingJob = { id: this.nextId++, payload, resolve, reject };
      if (role === 'reader') this.readQueue.push(job);
      else this.writeQueue.push(job);
      this.pump();
    });
  }

  private pump(): void {
    if (this.writer && !this.writer.busy && this.writeQueue.length > 0) {
      const job = this.writeQueue.shift()!;
      this.writer.busy = job;
      this.writer.worker.postMessage({ id: job.id, ...job.payload });
    }
    for (const reader of this.readers) {
      if (!reader.busy && this.readQueue.length > 0) {
        const job = this.readQueue.shift()!;
        reader.busy = job;
        reader.worker.postMessage({ id: job.id, ...job.payload });
      }
    }
  }

  query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.enqueue('reader', { op: 'query', sql, params }) as Promise<T[]>;
  }

  queryOnWriter<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.enqueue('writer', { op: 'query', sql, params }) as Promise<T[]>;
  }

  run(sql: string, params: unknown[] = []): Promise<{ changes: number; lastInsertRowid: number }> {
    return this.enqueue('writer', { op: 'run', sql, params }) as Promise<{
      changes: number;
      lastInsertRowid: number;
    }>;
  }

  execute(statements: Array<{ sql: string; params?: unknown[] }>): Promise<void> {
    if (statements.length === 0) return Promise.resolve();
    return this.enqueue('writer', { op: 'execute', statements }) as Promise<void>;
  }

  backupTo(destPath: string): Promise<void> {
    return this.enqueue('writer', { op: 'backup', destPath }) as Promise<void>;
  }

  async close(): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true;

    // Reject queued reads immediately so readers finish fast, while draining queued writes cleanly.
    const droppedReads = this.readQueue.splice(0);
    for (const q of droppedReads) {
      q.reject(new Error('SqlitePool is closing'));
    }

    const readers = [...this.readers];
    const readDeadline = Date.now() + 600;
    while (readers.some((r) => r.busy !== null) && Date.now() < readDeadline) {
      await new Promise<void>((r) => setTimeout(r, 12));
    }

    // 1. Detach & terminate all reader connections FIRST so the writer can TRUNCATE the WAL cleanly.
    await Promise.allSettled(
      readers.map(async (slot) => {
        if (!slot.busy) {
          await this.sendDirect(slot, { op: 'close' }).catch(() => {});
        }
        await slot.worker.terminate();
      })
    );
    this.readers = [];

    // 2. Drain any in-flight or queued writes before closing & checkpointing the writer.
    const writeDeadline = Date.now() + 2000;
    while (
      this.writer &&
      (this.writer.busy !== null || this.writeQueue.length > 0) &&
      Date.now() < writeDeadline
    ) {
      this.pump();
      await new Promise<void>((r) => setTimeout(r, 12));
    }

    const stalledWrites = this.writeQueue.splice(0);
    for (const q of stalledWrites) {
      q.reject(new Error('SqlitePool closed before queued write completed'));
    }

    // 3. Close the writer worker (runs PRAGMA optimize + PRAGMA wal_checkpoint(TRUNCATE) + db.close()).
    const writerSlot = this.writer;
    this.writer = null;
    this.closed = true;
    if (writerSlot) {
      if (!writerSlot.busy) {
        await this.sendDirect(writerSlot, { op: 'close' }).catch(() => {});
      }
      await writerSlot.worker.terminate();
    }
  }
}
