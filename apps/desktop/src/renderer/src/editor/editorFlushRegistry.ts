/**
 * Global registry of active editor pending-edit flushers (`CureEditor` Yjs 360ms debounce + Markdown source 220ms debounce).
 * Consumed on `visibilitychange` (`hidden`) and Electron `cure:app:flush-before-close` so `Alt+F4` / window close
 * commits every keystroke before main snapshots `sync_outbox` or checkpoints SQLite WAL.
 */

type EditorFlushFn = () => void | Promise<void>;

interface RegisteredEntry {
  id: string;
  flush: EditorFlushFn;
}

const registry = new Set<RegisteredEntry>();

export function registerEditorFlush(id: string, flush: EditorFlushFn): () => void {
  const entry: RegisteredEntry = { id, flush };
  registry.add(entry);
  return () => {
    registry.delete(entry);
  };
}

export async function flushAllRegisteredEditors(): Promise<void> {
  if (registry.size === 0) return;
  const snapshot = [...registry];
  await Promise.allSettled(
    snapshot.map(async (entry) => {
      await entry.flush();
    })
  );
}

export function getRegisteredEditorFlushCount(): number {
  return registry.size;
}
