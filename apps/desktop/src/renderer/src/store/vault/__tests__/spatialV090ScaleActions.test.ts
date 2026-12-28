import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VaultRelationIndex,
  type Desk,
  type Folio,
  type KnowledgeGraphNode,
  type Leaf,
  type Placement,
  type Source
} from '@cure/core';
import {
  buildGraphSpatialHitGrid,
  hitTestGraphSpatialGrid
} from '../../../components/graph/useGraphCanvasRenderer';
import { buildLedgerRows } from '../../../components/ledger/ledgerModel';
import { desktopApi } from '../../api';
import { useVaultStore } from '../../vaultStore';
import { cancelPendingMeasuredHeights, vaultRuntime } from '../vaultRuntime';

function makeLeaf(id: string, title: string, contentMd: string): Leaf {
  return {
    id,
    title,
    plainText: contentMd,
    contentMd,
    tags: ['课题/定量'],
    status: 'note',
    sourceId: null,
    sourcePage: null,
    sourceAnnotationId: null,
    daybookDate: null,
    createdBy: 'user',
    kind: 'note',
    widgetCode: '',
    widgetData: {},
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    deletedAtHlc: null
  };
}

describe('v0.9.0 Renderer Store & Spatial Hot-Path Coalescing', () => {
  afterEach(() => {
    cancelPendingMeasuredHeights();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('coalesces 60 ResizeObserver updatePlacementMeasuredHeight callbacks per rAF into 1 Map clone & 1 IPC commit', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {
      rafQueue.length = 0;
    });

    const commitSpy = vi.spyOn(desktopApi, 'commitMutations').mockResolvedValue(undefined);

    const deskId = 'desk-raf-test';
    const leaves = new Map<string, Leaf>();
    const placements = new Map<string, Placement>();
    for (let i = 0; i < 60; i++) {
      const lid = `raf-leaf-${i}`;
      const pid = `raf-pl-${i}`;
      leaves.set(lid, makeLeaf(lid, `卡片 ${i}`, `内容 ${i}`));
      placements.set(pid, {
        id: pid,
        deskId,
        leafId: lid,
        folioId: null,
        x: (i % 10) * 300,
        y: Math.floor(i / 10) * 220,
        width: 280,
        height: 180,
        zIndex: i,
        orderKey: 'a0',
        flowRole: 'body',
        isFolded: false,
        isAutoHeight: true,
        tint: 'default',
        bridgeNote: '',
        headingShift: 0,
        deletedAtHlc: null
      });
    }

    useVaultStore.setState({ leaves, placements });
    const initialMapRef = useVaultStore.getState().placements;

    let setTransitions = 0;
    const unsub = useVaultStore.subscribe((next, prev) => {
      if (next.placements !== prev.placements) setTransitions += 1;
    });

    try {
      const { updatePlacementMeasuredHeight } = useVaultStore.getState();
      for (let i = 0; i < 60; i++) {
        updatePlacementMeasuredHeight(`raf-pl-${i}`, 240 + i);
      }
      // Sub-3px jitter on card 0 should not force extra flush if already queued, and latest value wins
      updatePlacementMeasuredHeight('raf-pl-0', 268.2);

      // Before rAF fires: zero store transitions and zero IPC commits
      expect(setTransitions).toBe(0);
      expect(commitSpy).toHaveBeenCalledTimes(0);
      expect(useVaultStore.getState().placements).toBe(initialMapRef);
      expect(vaultRuntime.pendingMeasuredHeights.size).toBe(60);

      // Flush single rAF frame
      expect(rafQueue).toHaveLength(1);
      const cb = rafQueue.shift()!;
      cb(16.67);

      expect(setTransitions).toBe(1);
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(commitSpy.mock.calls[0]?.[0]?.entities).toHaveLength(60);
      expect(useVaultStore.getState().placements.get('raf-pl-0')?.height).toBe(269);
      expect(useVaultStore.getState().placements.get('raf-pl-59')?.height).toBe(299);
    } finally {
      unsub();
    }
  });

  it('projects 10,000-leaf / 3,000-placement Ledger rows in O(L + P) using placementIdsByLeaf & VaultRelationIndex', () => {
    const desks = new Map<string, Desk>([
      [
        'd0',
        {
          id: 'd0',
          title: '主白板',
          flowMode: 'spatial',
          parentDeskId: null,
          viewport: { x: 0, y: 0, zoom: 1 },
          createdAt: 1,
          updatedAt: 1,
          deletedAtHlc: null
        }
      ]
    ]);
    const folios = new Map<string, Folio>();
    const sources = new Map<string, Source>();
    const leaves = new Map<string, Leaf>();
    const placements = new Map<string, Placement>();
    const placementIdsByLeaf = new Map<string, Set<string>>();

    for (let i = 0; i < 10_000; i++) {
      const lid = `led-l-${i}`;
      leaves.set(lid, makeLeaf(lid, `台账卡_${i}`, `包含混合文本 React ${i} #分析/样本`));
    }
    for (let i = 0; i < 3_000; i++) {
      const lid = `led-l-${i % 2_500}`;
      const pid = `led-p-${i}`;
      placements.set(pid, {
        id: pid,
        deskId: 'd0',
        leafId: lid,
        folioId: null,
        x: i * 10,
        y: i * 10,
        width: 280,
        height: 180,
        zIndex: 1,
        orderKey: 'a0',
        flowRole: i % 4 === 0 ? 'aside' : 'body',
        isFolded: false,
        isAutoHeight: true,
        tint: 'default',
        bridgeNote: '',
        headingShift: 0,
        deletedAtHlc: null
      });
      const set = placementIdsByLeaf.get(lid) ?? new Set<string>();
      set.add(pid);
      placementIdsByLeaf.set(lid, set);
    }

    const rel = new VaultRelationIndex();
    rel.syncLeavesMap(leaves);

    // Warm V8 JIT & lazy word-count cache once, then measure warm O(L + P) projection
    buildLedgerRows({
      leaves,
      desks,
      folios,
      placements,
      placementIdsByLeaf,
      sources,
      activeDeskId: 'd0',
      relationIndex: rel
    });

    const t0 = performance.now();
    const rows = buildLedgerRows({
      leaves,
      desks,
      folios,
      placements,
      placementIdsByLeaf,
      sources,
      activeDeskId: 'd0',
      relationIndex: rel
    });
    const elapsedMs = performance.now() - t0;

    expect(rows).toHaveLength(10_000);
    expect(rows[0]?.appearances.length).toBeGreaterThanOrEqual(1);
    expect(rows[9_999]?.effectiveRole).toBe('unplaced');
    expect(rows[0]?.tags).toContain('分析/样本');
    expect(elapsedMs).toBeLessThan(80);
  });

  it('hit-tests 10,000 KnowledgeGraph nodes in O(1) with exact parity against brute-force scan', () => {
    const nodes: KnowledgeGraphNode[] = [];
    for (let i = 0; i < 10_000; i++) {
      const angle = i * 2.399963229728653;
      const dist = 68 * Math.sqrt(i + 1);
      nodes.push({
        id: `leaf:n-${i}`,
        entityId: `n-${i}`,
        kind: 'leaf',
        label: `节点 ${i}`,
        subtitle: '主白板',
        degree: i % 8,
        isOrphan: false,
        onActiveDesk: true,
        x: Math.round(Math.cos(angle) * dist * 10) / 10,
        y: Math.round(Math.sin(angle) * dist * 10) / 10,
        radius: 8 + (i % 5)
      });
    }

    const grid = buildGraphSpatialHitGrid(nodes);
    for (const sampleIdx of [0, 17, 420, 2_888, 7_531, 9_999]) {
      const target = nodes[sampleIdx]!;
      const qx = target.x + 2.5;
      const qy = target.y - 1.5;
      const gridHit = hitTestGraphSpatialGrid(grid, nodes, qx, qy, 0.85);
      const bruteHit = hitTestGraphSpatialGrid(null, nodes, qx, qy, 0.85);
      expect(gridHit?.id).toBe(bruteHit?.id);
    }
    expect(hitTestGraphSpatialGrid(grid, nodes, 999_999, 999_999, 1)).toBeNull();
  });
});
