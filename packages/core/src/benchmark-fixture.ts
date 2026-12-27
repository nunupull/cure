/**
 * Deterministic large-desk benchmark fixture generator (`CURE-008`).
 * Produces realistic multi-folio whiteboards with spine + reference threads for both
 * interactive renderer stress testing (`createBenchmarkDesk`) and automated P50/P99 regression gates.
 */

import type { SeedData } from './demo-seed';
import {
  CURE_CONSTANTS,
  type Desk,
  type Folio,
  type Leaf,
  type LeafTint,
  type Placement,
  type Rect,
  type Thread
} from './types';

export interface LargeDeskFixture extends SeedData {
  spatialBatch: Array<{ kind: 'folio' | 'placement'; id: string; rect: Rect }>;
}

export function createLargeDeskBenchmarkFixture(
  count = 360,
  opts?: { tag?: string; now?: number }
): LargeDeskFixture {
  const n = Math.max(12, Math.min(50000, Math.floor(count)));
  const tag = opts?.tag ?? 'bench';
  const now = opts?.now ?? Date.now();
  const deskId = `bench-desk-${tag}`;

  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const cardW = 300;
  const cardH = 160;
  const stepX = 350;
  const stepY = 210;
  const groupSpan = 10;
  const tints: LeafTint[] = [
    'default',
    'ginkgo',
    'camellia',
    'bamboo',
    'celadon',
    'wisteria',
    'walnut'
  ];

  const gCols = Math.ceil(cols / groupSpan);
  const gRows = Math.ceil(rows / groupSpan);
  const folios: Folio[] = [];
  const folioIdAt = (gx: number, gy: number): string => `bench-folio-${tag}-${gy * gCols + gx}`;
  for (let gy = 0; gy < gRows; gy++) {
    for (let gx = 0; gx < gCols; gx++) {
      const gi = gy * gCols + gx;
      const cCount = Math.min(groupSpan, cols - gx * groupSpan);
      const rCount = Math.min(groupSpan, rows - gy * groupSpan);
      folios.push({
        id: folioIdAt(gx, gy),
        deskId,
        parentFolioId: null,
        title: `分组 ${gi + 1}`,
        tint: tints[(gi % (tints.length - 1)) + 1]!,
        x: gx * groupSpan * stepX - 28,
        y: gy * groupSpan * stepY - 56,
        width: cCount * stepX + 6,
        height: rCount * stepY + 34,
        isCollapsed: false,
        orderKey: `bf${String(gi).padStart(5, '0')}`,
        zIndex: 1,
        deletedAtHlc: null
      });
    }
  }

  const leaves: Leaf[] = new Array(n);
  const placements: Placement[] = new Array(n);
  const threads: Thread[] = [];
  const spatialBatch: Array<{ kind: 'folio' | 'placement'; id: string; rect: Rect }> = new Array(
    folios.length + n
  );
  let si = 0;
  for (const f of folios) {
    spatialBatch[si++] = {
      kind: 'folio',
      id: f.id,
      rect: { x: f.x, y: f.y, width: f.width, height: f.height }
    };
  }

  const topics = ['模型', '引证', '反例', '观察', '注记', '方法', '脉络', '摘要'];
  for (let i = 0; i < n; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const isHub = i % 101 === 0;
    const topic = topics[i % topics.length]!;
    const title = isHub ? `核心枢纽 · ${topic} #${i + 1}` : `${topic} #${i + 1}`;
    const leafId = `bench-leaf-${tag}-${i}`;
    const placeId = `bench-place-${tag}-${i}`;
    const x = col * stepX;
    const y = row * stepY;

    leaves[i] = {
      id: leafId,
      title,
      plainText: `${title} 临时内存压测卡片，不会写入本地数据库。`,
      contentMd: `## ${title}\n\n临时内存压测卡片，关闭标签后自动释放，不会写入本地 SQLite。`,
      tags: [],
      status: 'note',
      sourceId: null,
      sourcePage: null,
      sourceAnnotationId: null,
      daybookDate: null,
      createdBy: 'user',
      kind: 'note',
      widgetCode: '',
      widgetData: {},
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    placements[i] = {
      id: placeId,
      deskId,
      leafId,
      folioId: folioIdAt(Math.floor(col / groupSpan), Math.floor(row / groupSpan)),
      x,
      y,
      width: cardW,
      height: cardH,
      isAutoHeight: false,
      isFolded: false,
      tint: isHub ? 'camellia' : tints[i % tints.length]!,
      flowRole: i % 17 === 0 ? 'aside' : 'body',
      orderKey: `bp${String(i).padStart(6, '0')}`,
      bridgeNote: '',
      headingShift: 0,
      zIndex: isHub ? 20 : 10,
      deletedAtHlc: null
    };
    spatialBatch[si++] = {
      kind: 'placement',
      id: placeId,
      rect: { x, y, width: cardW, height: cardH }
    };

    if (col > 0 && col % 2 === 1) {
      threads.push({
        id: `bench-thread-${tag}-s-${i}`,
        deskId,
        kind: 'spine',
        fromType: 'placement',
        fromId: `bench-place-${tag}-${i - 1}`,
        fromSide: 'right',
        toType: 'placement',
        toId: placeId,
        toSide: 'left',
        routeStyle: 'straight',
        label: '',
        tint: 'default',
        controlPoints: [],
        deletedAtHlc: null
      });
    }
    if (i > 0 && !isHub && i % 9 === 0) {
      const hubIdx = Math.floor(i / 101) * 101;
      threads.push({
        id: `bench-thread-${tag}-r-${i}`,
        deskId,
        kind: 'reference',
        fromType: 'placement',
        fromId: placeId,
        fromSide: 'auto',
        toType: 'placement',
        toId: `bench-place-${tag}-${hubIdx}`,
        toSide: 'auto',
        routeStyle: 'curve',
        label: '',
        tint: 'default',
        controlPoints: [],
        deletedAtHlc: null
      });
    }
  }

  const totalW = cols * stepX;
  const totalH = rows * stepY;
  const fitZoom = Math.max(
    CURE_CONSTANTS.MIN_ZOOM,
    Math.min(0.24, Math.min(1100 / totalW, 680 / totalH))
  );
  const desk: Desk = {
    id: deskId,
    title: `压测 · ${n.toLocaleString()} 卡`,
    flowMode: 'spatial',
    parentDeskId: null,
    viewport: {
      zoom: fitZoom,
      x: Math.round(620 - (totalW / 2) * fitZoom),
      y: Math.round(380 - (totalH / 2) * fitZoom)
    },
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  };

  return { desk, folios, placements, threads, leaves, spatialBatch };
}
