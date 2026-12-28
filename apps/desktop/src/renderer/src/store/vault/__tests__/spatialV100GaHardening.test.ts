import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWelcomeSeed,
  extractSubDeskTargetId,
  projectDeskToManuscript,
  projectDeskToMindmap
} from '@cure/core';
import { createSubDeskAndPlacePortal } from '../../../components/desk/subDeskActions';
import { desktopApi } from '../../api';
import { undoStack, useVaultStore } from '../../vaultStore';

describe('Cure v1.0.0 GA Spatial Hardening (Welcome Seed, Atomic Portal Undo, Title Sync)', () => {
  afterEach(() => {
    undoStack.clear();
    vi.restoreAllMocks();
  });

  it('ships a 5-view welcome seed (Ctrl+1..5 including Knowledge Graph) with clean unnumbered folio headings', () => {
    const seed = createWelcomeSeed(1_760_000_000_000);
    const leaf1 = seed.leaves.find((l) => l.id === 'leaf-welcome-1');
    const leaf4 = seed.leaves.find((l) => l.id === 'leaf-welcome-4');

    expect(leaf1?.contentMd).toContain('## 一张画布，五种视角');
    expect(leaf1?.contentMd).toContain('**图谱** `Ctrl+5`');
    expect(leaf4?.contentMd).toContain('Word / PDF / Markdown / BibTeX');
    for (const folio of seed.folios) {
      expect(folio.title).not.toMatch(/^0[12]\s*·/);
    }

    const leavesById = new Map(seed.leaves.map((l) => [l.id, l]));
    const manuscript = projectDeskToManuscript({
      desk: seed.desk,
      placements: seed.placements,
      folios: seed.folios,
      threads: seed.threads,
      leavesById
    });
    expect(manuscript.chapters.map((c) => c.title)).toEqual([
      '空间思考，笔记成稿',
      '秩序、工作区与上手体验'
    ]);

    const mindmap = projectDeskToMindmap({
      desk: seed.desk,
      folios: seed.folios,
      placements: seed.placements,
      threads: seed.threads,
      leavesById
    });
    expect(mindmap.nodes.length).toBeGreaterThanOrEqual(7);
  });

  it('wraps createSubDeskAndPlacePortal in a single atomic UndoStack entry and syncs portal Leaf titles inside renameDesk', () => {
    vi.spyOn(desktopApi, 'commitMutations').mockResolvedValue(undefined);
    undoStack.clear();

    const seed = createWelcomeSeed(1_760_000_000_000);
    useVaultStore.setState({
      desks: new Map([[seed.desk.id, seed.desk]]),
      folios: new Map(seed.folios.map((f) => [f.id, f])),
      leaves: new Map(seed.leaves.map((l) => [l.id, l])),
      placements: new Map(seed.placements.map((p) => [p.id, p])),
      threads: new Map(seed.threads.map((t) => [t.id, t])),
      placementIdsByDesk: new Map([[seed.desk.id, new Set(seed.placements.map((p) => p.id))]]),
      folioIdsByDesk: new Map([[seed.desk.id, new Set(seed.folios.map((f) => f.id))]]),
      threadIdsByDesk: new Map([[seed.desk.id, new Set(seed.threads.map((t) => t.id))]]),
      placementIdsByLeaf: new Map(seed.placements.map((p) => [p.leafId, new Set([p.id])]))
    });

    const res = createSubDeskAndPlacePortal({
      hostDeskId: seed.desk.id,
      title: '文献分章子课题',
      caption: '收录方法论对比卡片',
      x: 320,
      y: 240
    });
    expect(res).not.toBeNull();
    const { subDesk, leaf: portalLeaf, placement: portalPlacement } = res!;

    expect(useVaultStore.getState().desks.has(subDesk.id)).toBe(true);
    expect(useVaultStore.getState().placements.has(portalPlacement.id)).toBe(true);
    expect(extractSubDeskTargetId(useVaultStore.getState().leaves.get(portalLeaf.id))).toBe(
      subDesk.id
    );

    // 1. Renaming the sub-board updates the portal Leaf title/markdown/plainText at mutation time
    useVaultStore.getState().renameDesk(subDesk.id, '方法论深水区对比');
    const updatedPortalLeaf = useVaultStore.getState().leaves.get(portalLeaf.id);
    expect(updatedPortalLeaf?.title).toBe('方法论深水区对比');
    expect(updatedPortalLeaf?.contentMd).toContain('## 方法论深水区对比');
    expect(updatedPortalLeaf?.contentMd).toContain('收录方法论对比卡片');

    // 2. Single Ctrl+Z undo removes BOTH the portal placement AND the newly created sub-board (0 orphan desks!)
    expect(undoStack.undo()).toBe(true);
    expect(useVaultStore.getState().placements.has(portalPlacement.id)).toBe(false);
    expect(useVaultStore.getState().desks.has(subDesk.id)).toBe(false);

    // 3. Single Ctrl+Y / Ctrl+Shift+Z redo restores BOTH the sub-board AND the portal placement
    expect(undoStack.redo()).toBe(true);
    expect(useVaultStore.getState().desks.has(subDesk.id)).toBe(true);
    expect(useVaultStore.getState().placements.has(portalPlacement.id)).toBe(true);
  });
});
