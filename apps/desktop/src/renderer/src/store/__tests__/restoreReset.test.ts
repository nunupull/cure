import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { uint8ToBase64, ydocHub } from '../ydocHub';

function encodeLeafText(heading: string, paragraph: string): string {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment('content');
  const h = new Y.XmlElement('heading');
  h.setAttribute('level', 2 as unknown as string);
  h.insert(0, [new Y.XmlText(heading)]);
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(paragraph)]);
  frag.insert(0, [h, p]);
  const b64 = uint8ToBase64(Y.encodeStateAsUpdate(doc));
  doc.destroy();
  return b64;
}

describe('Renderer vault restore reset invariants (ydocHub epoch & uiStore tab/drawer pruning)', () => {
  it('marks pre-restore ManagedDoc instances as disposed, increments epoch, and re-hydrates mounted leafIds cleanly', () => {
    ydocHub.attachYjs(Y);
    const preRestoreB64 = encodeLeafText('旧标题', '恢复前误删后的脏草稿');
    ydocHub.hydrateFromSnapshot(
      { 'leaf-shared': JSON.stringify([preRestoreB64]) },
      [{ id: 'leaf-shared', contentMd: '## 旧标题\n\n恢复前误删后的脏草稿' }]
    );

    const mountedBefore = ydocHub.getOrCreate('leaf-shared', Y);
    expect(mountedBefore.disposed).toBeUndefined();
    expect(mountedBefore.doc.getXmlFragment('content').toString()).toContain('恢复前误删后的脏草稿');

    let epochNotifications = 0;
    const epochBefore = ydocHub.getEpoch();
    const unsub = ydocHub.subscribeEpoch(() => {
      epochNotifications += 1;
    });

    const restoredB64 = encodeLeafText('已恢复标题', '备份归档中的历史完整正文');
    ydocHub.hydrateFromSnapshot(
      { 'leaf-shared': JSON.stringify([restoredB64]) },
      [{ id: 'leaf-shared', contentMd: '## 已恢复标题\n\n备份归档中的历史完整正文' }]
    );
    unsub();

    // 1. Old ManagedDoc must be marked disposed so mounted CureEditor cleanup never flushes stale deltas into restored DB
    expect(mountedBefore.disposed).toBe(true);
    expect(epochNotifications).toBe(1);
    expect(ydocHub.getEpoch()).toBe(epochBefore + 1);

    // 2. Re-querying the exact same leafId returns a brand-new ManagedDoc hydrated with the restored Yjs history
    const mountedAfter = ydocHub.getOrCreate('leaf-shared', Y);
    expect(mountedAfter).not.toBe(mountedBefore);
    expect(mountedAfter.disposed).toBeUndefined();
    expect(mountedAfter.doc.getXmlFragment('content').toString()).toContain('备份归档中的历史完整正文');
    expect(mountedAfter.doc.getXmlFragment('content').toString()).not.toContain('恢复前误删后的脏草稿');
  });

  it('prunes dead desk tabs and clears stale inspector/source/selection pointers on fullReset', async () => {
    const g = globalThis as Record<string, unknown>;
    if (!g.window) {
      g.window = globalThis;
    }
    const { useUiStore } = await import('../uiStore');

    useUiStore.setState({
      page: 'reading',
      tabs: [
        { id: 'tab:desk-deleted-1', deskId: 'desk-deleted-1' },
        { id: 'tab:desk-deleted-2', deskId: 'desk-deleted-2' }
      ],
      activeDeskId: 'desk-deleted-2',
      activeSourceId: 'src-deleted',
      readingJumpRequest: { sourceId: 'src-deleted', page: 4, nonce: 1 },
      inspectorLeafId: 'leaf-deleted',
      selectedPlacementIds: new Set(['place-old']),
      selectedFolioIds: new Set(['folio-old']),
      selectedThreadId: 'thread-old',
      focusingPlacementId: 'place-old',
      hoveredLeafId: 'leaf-deleted',
      scrollToPlacementRequest: { placementId: 'place-old', nonce: 2 }
    });

    const resolved = useUiStore.getState().reconcileVaultEntities({
      deskIds: new Map([['desk-restored', {}]]),
      leafIds: new Map([['leaf-restored', {}]]),
      sourceIds: new Map(),
      fallbackDeskId: 'desk-restored',
      fullReset: true
    });

    const after = useUiStore.getState();
    expect(resolved).toBe('desk-restored');
    expect(after.activeDeskId).toBe('desk-restored');
    expect(after.tabs).toEqual([{ id: 'tab:desk-restored', deskId: 'desk-restored' }]);
    expect(after.page).toBe('desk');
    expect(after.activeSourceId).toBeNull();
    expect(after.readingJumpRequest).toBeNull();
    expect(after.inspectorLeafId).toBeNull();
    expect(after.selectedPlacementIds.size).toBe(0);
    expect(after.selectedFolioIds.size).toBe(0);
    expect(after.selectedThreadId).toBeNull();
    expect(after.focusingPlacementId).toBeNull();
    expect(after.hoveredLeafId).toBeNull();
    expect(after.scrollToPlacementRequest).toBeNull();
  });
});
