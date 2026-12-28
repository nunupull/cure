import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api', () => ({
  isElectronEnv: false,
  desktopApi: {
    commitMutations: vi.fn().mockResolvedValue(undefined),
    saveYjsUpdate: vi.fn().mockResolvedValue(undefined),
    searchLeaves: vi.fn().mockResolvedValue([]),
    searchSources: vi.fn().mockResolvedValue([]),
    findLeafDesks: vi.fn().mockResolvedValue([]),
    loadAllLeaves: vi.fn().mockResolvedValue({ leaves: [], yjsStates: {} }),
    loadDeskEntities: vi.fn().mockResolvedValue({
      deskId: '',
      leaves: [],
      folios: [],
      placements: [],
      threads: [],
      inkStrokes: [],
      yjsStates: {}
    }),
    setNativeTheme: vi.fn().mockResolvedValue(undefined)
  }
}));

import { STARTER_DESK_TEMPLATES, type KnowledgeGraphNode } from '@cure/core';
import { pickDirectionalGraphNeighbor } from '../../../components/graph/graphExportClient';
import {
  applyDeskTemplateToVault,
  saveCurrentDeskAsUserTemplate
} from '../bundleBenchmarkActions';
import { undoStack, useVaultStore } from '../../vaultStore';

describe('v0.7.0 template collision-free instantiation, atomic Ctrl+G/Ink/Source/Annotation/Split undo & graph nav', () => {
  beforeEach(() => {
    undoStack.clear();
    useVaultStore.setState({
      ready: true,
      allLeavesLoaded: true,
      leaves: new Map(),
      desks: new Map(),
      folios: new Map(),
      placements: new Map(),
      threads: new Map(),
      sources: new Map(),
      annotations: new Map(),
      inkStrokes: new Map(),
      placementIdsByDesk: new Map(),
      folioIdsByDesk: new Map(),
      threadIdsByDesk: new Map(),
      placementIdsByLeaf: new Map(),
      annotationIdsBySource: new Map(),
      inkStrokeIdsByDesk: new Map()
    });
  });

  it('never overwrites entities when importing the same SeedData twice and supports undoable in-place empty desk templates', () => {
    const rawBundle = STARTER_DESK_TEMPLATES[0]!.build(1_735_000_000_000);
    const deskA = useVaultStore.getState().importDeskBundle(rawBundle);
    const deskB = useVaultStore.getState().importDeskBundle(rawBundle);

    expect(deskA.id).not.toBe(deskB.id);
    expect(useVaultStore.getState().desks.size).toBe(2);
    expect(useVaultStore.getState().leaves.size).toBe(rawBundle.leaves.length * 2);
    expect(useVaultStore.getState().placements.size).toBe(rawBundle.placements.length * 2);

    // Populate an empty desk in-place and undo/redo cleanly
    const emptyDesk = useVaultStore.getState().createDesk('未命名白板');
    applyDeskTemplateToVault('paper-chapter-outline', { populateEmptyDeskId: emptyDesk.id });
    expect(useVaultStore.getState().desks.get(emptyDesk.id)?.title).toBe('论文分章大纲');
    expect(useVaultStore.getState().placementIdsByDesk.get(emptyDesk.id)?.size).toBe(4);

    const saved = saveCurrentDeskAsUserTemplate(emptyDesk.id, '我的分章模板');
    expect(saved?.bundle.desk.title).toBe('我的分章模板');

    undoStack.undo();
    expect(useVaultStore.getState().desks.get(emptyDesk.id)?.title).toBe('未命名白板');
    expect(useVaultStore.getState().placementIdsByDesk.get(emptyDesk.id)?.size ?? 0).toBe(0);

    undoStack.redo();
    expect(useVaultStore.getState().desks.get(emptyDesk.id)?.title).toBe('论文分章大纲');
    expect(useVaultStore.getState().placementIdsByDesk.get(emptyDesk.id)?.size).toBe(4);
  });

  it('executes wrapPlacementsInFolio (Ctrl+G), ink erase/clear, annotation/source delete, and card split as atomic undo/redo transactions', () => {
    const desk = useVaultStore.getState().createDesk('原子撤销测试');
    const outerFolio = useVaultStore.getState().createFolio(
      desk.id,
      { x: 20, y: 20, width: 900, height: 600 },
      '外层章节'
    );
    const c1 = useVaultStore.getState().createLeafOnDesk(desk.id, {
      x: 80,
      y: 100,
      folioId: outerFolio.id,
      initialMd: '## 第一节\n\n上半段\n\n下半段',
      focus: false
    });
    const c2 = useVaultStore.getState().createLeafOnDesk(desk.id, {
      x: 440,
      y: 100,
      folioId: null,
      title: '游离卡',
      focus: false
    });

    // 1. Atomic Ctrl+G wrapPlacementsInFolio: Undo restores outerFolio.id on c1 & null on c2; Redo restores innerFolio on both!
    const innerFolio = useVaultStore
      .getState()
      .wrapPlacementsInFolio(desk.id, [c1.placement.id, c2.placement.id], '内聚子组')!;
    expect(useVaultStore.getState().placements.get(c1.placement.id)?.folioId).toBe(innerFolio.id);
    expect(useVaultStore.getState().placements.get(c2.placement.id)?.folioId).toBe(innerFolio.id);

    undoStack.undo();
    expect(useVaultStore.getState().folios.has(innerFolio.id)).toBe(false);
    expect(useVaultStore.getState().placements.get(c1.placement.id)?.folioId).toBe(outerFolio.id);
    expect(useVaultStore.getState().placements.get(c2.placement.id)?.folioId).toBeNull();

    undoStack.redo();
    expect(useVaultStore.getState().folios.has(innerFolio.id)).toBe(true);
    expect(useVaultStore.getState().placements.get(c1.placement.id)?.folioId).toBe(innerFolio.id);
    expect(useVaultStore.getState().placements.get(c2.placement.id)?.folioId).toBe(innerFolio.id);

    // 2. Ink erase & clearDeskInk atomic undo/redo
    const s1 = useVaultStore.getState().addInkStroke(desk.id, {
      points: [[10, 10, 0.5], [40, 40, 0.6]],
      color: '#222',
      size: 4
    });
    const s2 = useVaultStore.getState().addInkStroke(desk.id, {
      points: [[50, 50, 0.5], [90, 90, 0.6]],
      color: '#222',
      size: 4
    });
    useVaultStore.getState().clearDeskInk(desk.id);
    expect(useVaultStore.getState().inkStrokes.size).toBe(0);
    undoStack.undo();
    expect(useVaultStore.getState().inkStrokes.has(s1.id)).toBe(true);
    expect(useVaultStore.getState().inkStrokes.has(s2.id)).toBe(true);

    // 3. deleteAnnotation clears stale leaf.sourceAnnotationId and restores it on undo
    const src = useVaultStore.getState().createSource({ kind: 'pdf', title: '测试论文.pdf', pageCount: 12 });
    const ann = useVaultStore.getState().createAnnotation({
      sourceId: src.id,
      kind: 'pdf_text',
      page: 3,
      quote: '关键实证结论'
    });
    const sent = useVaultStore.getState().sendAnnotationToDesk(ann.id, desk.id, 'aside')!;
    expect(useVaultStore.getState().leaves.get(sent.leaf.id)?.sourceAnnotationId).toBe(ann.id);

    useVaultStore.getState().deleteAnnotation(ann.id);
    expect(useVaultStore.getState().annotations.has(ann.id)).toBe(false);
    expect(useVaultStore.getState().leaves.get(sent.leaf.id)?.sourceAnnotationId).toBeNull();

    undoStack.undo();
    expect(useVaultStore.getState().annotations.has(ann.id)).toBe(true);
    expect(useVaultStore.getState().leaves.get(sent.leaf.id)?.sourceAnnotationId).toBe(ann.id);

    // 4. deleteSource clears sourceId/sourcePage/sourceAnnotationId and restores all on undo
    useVaultStore.getState().deleteSource(src.id);
    expect(useVaultStore.getState().sources.has(src.id)).toBe(false);
    expect(useVaultStore.getState().leaves.get(sent.leaf.id)?.sourceId).toBeNull();
    undoStack.undo();
    expect(useVaultStore.getState().sources.has(src.id)).toBe(true);
    expect(useVaultStore.getState().annotations.has(ann.id)).toBe(true);
    expect(useVaultStore.getState().leaves.get(sent.leaf.id)?.sourceId).toBe(src.id);
    expect(useVaultStore.getState().leaves.get(sent.leaf.id)?.sourcePage).toBe(3);

    // 5. splitPlacementAfter atomic undo/redo
    const splitP = useVaultStore
      .getState()
      .splitPlacementAfter(c1.placement.id, '## 第一节\n\n上半段', '## 第二节\n\n下半段')!;
    expect(useVaultStore.getState().placements.has(splitP.id)).toBe(true);
    expect(useVaultStore.getState().leaves.get(c1.leaf.id)?.contentMd).toBe('## 第一节\n\n上半段');

    undoStack.undo();
    expect(useVaultStore.getState().placements.has(splitP.id)).toBe(false);
    expect(useVaultStore.getState().leaves.get(c1.leaf.id)?.contentMd).toBe(
      '## 第一节\n\n上半段\n\n下半段'
    );
  });

  it('traverses GraphView nodes directionally with cyclic fallback', () => {
    const nodes: KnowledgeGraphNode[] = [
      { id: 'n-left', entityId: '1', kind: 'leaf', label: '左', subtitle: '', degree: 3, isOrphan: false, onActiveDesk: true, x: -100, y: 0, radius: 8 },
      { id: 'n-right', entityId: '2', kind: 'leaf', label: '右', subtitle: '', degree: 1, isOrphan: false, onActiveDesk: true, x: 120, y: 10, radius: 8 },
      { id: 'n-down', entityId: '3', kind: 'source', label: '下', subtitle: '', degree: 2, isOrphan: false, onActiveDesk: false, x: -90, y: 180, radius: 8 }
    ];
    expect(pickDirectionalGraphNeighbor(nodes, null, 'right')?.id).toBe('n-left');
    expect(pickDirectionalGraphNeighbor(nodes, 'n-left', 'right')?.id).toBe('n-right');
    expect(pickDirectionalGraphNeighbor(nodes, 'n-left', 'down')?.id).toBe('n-down');
    expect(pickDirectionalGraphNeighbor(nodes, 'n-right', 'left')?.id).toBe('n-left');
  });
});
