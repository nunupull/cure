/**
 * Transactional closure command stack with bounded history and `useSyncExternalStore` support.
 * Distinct from per-leaf ProseMirror/Yjs text undo; supports pause/resume for confirmation dialogs.
 */

export interface UndoSubCommand {
  undo: () => void;
  redo: () => void;
}

interface HistoryEntry {
  id: number;
  label: string;
  commands: UndoSubCommand[];
}

export interface UndoSnapshot {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
}

export class UndoStack {
  private entries: HistoryEntry[] = [];
  private cursor = -1;
  private nextId = 1;
  private readonly limit: number;
  private recordingBuffer: UndoSubCommand[] | null = null;
  private applying = false;
  private listeners = new Set<() => void>();
  private snapshot: UndoSnapshot = Object.freeze({
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null
  });

  constructor(limit = 120) {
    this.limit = Math.max(1, limit);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): UndoSnapshot => this.snapshot;

  private refreshSnapshot(): void {
    const canUndo = this.cursor >= 0;
    const canRedo = this.cursor < this.entries.length - 1;
    const undoLabel = canUndo ? this.entries[this.cursor]!.label : null;
    const redoLabel = canRedo ? this.entries[this.cursor + 1]!.label : null;
    if (
      canUndo === this.snapshot.canUndo &&
      canRedo === this.snapshot.canRedo &&
      undoLabel === this.snapshot.undoLabel &&
      redoLabel === this.snapshot.redoLabel
    ) {
      return;
    }
    this.snapshot = Object.freeze({ canUndo, canRedo, undoLabel, redoLabel });
    for (const l of this.listeners) l();
  }

  get isApplying(): boolean {
    return this.applying;
  }

  push(cmd: UndoSubCommand, label = '操作'): number | null {
    if (this.applying) return null;
    if (this.recordingBuffer) {
      this.recordingBuffer.push(cmd);
      return null;
    }
    return this.commit([cmd], label);
  }

  record<T>(label: string, fn: (add: (cmd: UndoSubCommand) => void) => T): T {
    if (this.applying) {
      return fn(() => {});
    }
    // Nested record coalesces into outer transaction
    if (this.recordingBuffer) {
      return fn((cmd) => this.recordingBuffer!.push(cmd));
    }
    const buf: UndoSubCommand[] = [];
    this.recordingBuffer = buf;
    try {
      const result = fn((cmd) => buf.push(cmd));
      this.recordingBuffer = null;
      if (buf.length > 0) {
        this.commit(buf, label);
      }
      return result;
    } catch (err) {
      this.recordingBuffer = null;
      throw err;
    }
  }

  private commit(commands: UndoSubCommand[], label: string): number {
    if (this.cursor < this.entries.length - 1) {
      this.entries = this.entries.slice(0, this.cursor + 1);
    }
    const id = this.nextId++;
    this.entries.push({ id, label, commands });
    if (this.entries.length > this.limit) {
      this.entries.shift();
    }
    this.cursor = this.entries.length - 1;
    this.refreshSnapshot();
    return id;
  }

  undo(): boolean {
    if (this.cursor < 0 || this.applying) return false;
    const entry = this.entries[this.cursor]!;
    this.cursor -= 1;
    this.applying = true;
    try {
      for (let i = entry.commands.length - 1; i >= 0; i--) {
        entry.commands[i]!.undo();
      }
    } finally {
      this.applying = false;
      this.refreshSnapshot();
    }
    return true;
  }

  redo(): boolean {
    if (this.cursor >= this.entries.length - 1 || this.applying) return false;
    const entry = this.entries[this.cursor + 1]!;
    this.cursor += 1;
    this.applying = true;
    try {
      for (const cmd of entry.commands) {
        cmd.redo();
      }
    } finally {
      this.applying = false;
      this.refreshSnapshot();
    }
    return true;
  }

  clear(): void {
    this.entries = [];
    this.cursor = -1;
    this.refreshSnapshot();
  }
}
