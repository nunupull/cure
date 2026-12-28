import { describe, expect, it } from 'vitest';
import {
  AgentBudget,
  BudgetExceededError,
  HlcClock,
  SpatialIndex,
  UndoStack,
  WIDGET_TEMPLATES,
  alignRects,
  arrangeAsGrid,
  assembleManuscriptMarkdown,
  buildBacklinksIndex,
  buildFtsMatchQuery,
  compareHlc,
  compareOrderKeys,
  compileInteractiveWidget,
  computeAnnotationSortKey,
  computeSnap,
  countMixedText,
  createWelcomeSeed,
  distributeRects,
  exportDeskToJsonCanvas,
  extractInlineTags,
  extractWikiLinks,
  formatDaybookDate,
  generateKeyBetween,
  generateNKeysBetween,
  getMonthCalendarGrid,
  importJsonCanvasToDesk,
  importMarkdownToDesk,
  instrumentInfiniteLoopGuard,
  invokeOperation,
  isPublicIpAddress,
  operationsToMcpTools,
  operationsToOpenAiTools,
  projectDeskToManuscript,
  projectDeskToMindmap,
  resolveDataFieldDag,
  restoreFtsText,
  rotateNormalizedRect,
  routeThread,
  sanitizeFilename,
  signedViewportDistance,
  solveMarginaliaLayout,
  tokenizeForFts,
  unrotateNormalizedRect
} from '../index';

describe('HlcClock', () => {
  it('stays strictly monotonic even when system clock moves backward', () => {
    let now = 1_700_000_000_000;
    const clock = new HlcClock('devA', null, () => now);
    const t1 = clock.tick();
    now -= 50_000;
    const t2 = clock.tick();
    const t3 = clock.tick();
    expect(compareHlc(t1, t2)).toBe(-1);
    expect(compareHlc(t2, t3)).toBe(-1);
  });

  it('advances past a ahead-of-clock remote timestamp', () => {
    const clock = new HlcClock('devA', null, () => 1_700_000_000_000);
    const remote = new HlcClock('devB', null, () => 1_700_000_060_000).tick();
    const merged = clock.receive(remote);
    expect(compareHlc(remote, merged)).toBe(-1);
  });
});

describe('fractional indexing', () => {
  it('maintains strict ascending order across many repeated midpoint insertions', () => {
    const keys = generateNKeysBetween(null, null, 20);
    for (let i = 1; i < keys.length; i++) {
      expect(compareOrderKeys(keys[i - 1]!, keys[i]!)).toBeLessThan(0);
    }
    let lo = keys[5]!;
    const hi = keys[6]!;
    for (let i = 0; i < 40; i++) {
      const mid = generateKeyBetween(lo, hi);
      expect(compareOrderKeys(lo, mid)).toBeLessThan(0);
      expect(compareOrderKeys(mid, hi)).toBeLessThan(0);
      lo = mid;
    }
  });
});

describe('CJK FTS5 tokenizer', () => {
  it('splits CJK ideographs while preserving English words and round-trips cleanly', () => {
    const src = '空间与长文一体化 React 19 引擎';
    const tok = tokenizeForFts(src);
    expect(tok).toContain('React 19');
    expect(restoreFtsText(tok)).toBe(src);
    expect(buildFtsMatchQuery('空间 引擎')).toBe(
      '("空 间" OR ("空" AND "间")) AND ("引 擎" OR ("引" AND "擎"))'
    );
    expect(buildFtsMatchQuery('量 React 19')).toBe('"量" AND "React"* AND "19"*');
  });
});

describe('SpatialIndex & geometry', () => {
  it('indexes, updates, queries, and removes rects accurately', () => {
    const idx = new SpatialIndex();
    idx.upsert('placement', 'a', { x: 0, y: 0, width: 100, height: 100 });
    idx.upsert('placement', 'b', { x: 500, y: 500, width: 100, height: 100 });
    expect(idx.queryRect({ x: -10, y: -10, width: 50, height: 50 }).map((i) => i.id)).toEqual(['a']);
    idx.upsert('placement', 'a', { x: 520, y: 520, width: 100, height: 100 });
    expect(idx.queryRect({ x: 490, y: 490, width: 50, height: 50 }).length).toBe(2);
    idx.remove('placement', 'a');
    expect(idx.size).toBe(1);
  });

  it('prefers larger visible overlap in signedViewportDistance', () => {
    const vp = { x: 0, y: 0, width: 1000, height: 800 };
    const big = signedViewportDistance({ x: 100, y: 100, width: 400, height: 400 }, vp);
    const small = signedViewportDistance({ x: 100, y: 100, width: 50, height: 50 }, vp);
    const outside = signedViewportDistance({ x: 1200, y: 100, width: 100, height: 100 }, vp);
    expect(big).toBeLessThan(small);
    expect(small).toBeLessThan(0);
    expect(outside).toBeGreaterThan(0);
  });

  it('snaps to object edges and supports grid arrange, align, distribute, and thread routing', () => {
    const snap = computeSnap(
      { x: 103, y: 202, width: 200, height: 100 },
      [{ x: 100, y: 0, width: 200, height: 100 }],
      1,
      { enableSmartGuides: true, enableGridSnap: true }
    );
    expect(snap.x).toBe(100);
    expect(snap.guides.length).toBeGreaterThan(0);

    const packed = arrangeAsGrid([
      { id: '1', rect: { x: 0, y: 0, width: 200, height: 120 } },
      { id: '2', rect: { x: 900, y: 0, width: 200, height: 120 } }
    ]);
    expect(packed).toHaveLength(2);
    expect(
      alignRects(
        [
          { id: '1', rect: { x: 10, y: 0, width: 100, height: 50 } },
          { id: '2', rect: { x: 80, y: 100, width: 100, height: 50 } }
        ],
        'left'
      )[1]!.x
    ).toBe(10);
    const dist = distributeRects(
      [
        { id: '1', rect: { x: 0, y: 0, width: 100, height: 50 } },
        { id: '2', rect: { x: 110, y: 0, width: 100, height: 50 } },
        { id: '3', rect: { x: 400, y: 0, width: 100, height: 50 } }
      ],
      'x'
    );
    expect(dist[1]!.x).toBe(200);

    for (const style of ['curve', 'elbow', 'straight'] as const) {
      const r = routeThread(
        { x: 0, y: 0, width: 100, height: 100 },
        { x: 300, y: 80, width: 100, height: 100 },
        'auto',
        'auto',
        style
      );
      expect(r.d.startsWith('M')).toBe(true);
    }
  });
});

describe('flow projection & marginalia & export', () => {
  it('projects welcome seed with chapters, spine order, aside marginalia, and valid exports', () => {
    const seed = createWelcomeSeed(1_700_000_000_000);
    const leavesById = new Map(seed.leaves.map((l) => [l.id, l]));
    const proj = projectDeskToManuscript({
      desk: seed.desk,
      placements: seed.placements,
      folios: seed.folios,
      threads: seed.threads,
      leavesById
    });
    expect(proj.hasSpineCycle).toBe(false);
    expect(proj.chapters).toHaveLength(2);
    expect(proj.flatBody.map((b) => b.placement.id)).toEqual([
      'place-1',
      'place-2',
      'place-3',
      'place-4'
    ]);
    expect(proj.flatBody[1]!.asides.map((a) => a.placement.id)).toEqual(['place-aside']);
    expect(proj.totalCjkChars).toBeGreaterThan(100);

    const md = assembleManuscriptMarkdown(proj);
    expect(md).toContain('# 欢迎来到 Cure');
    expect(md).toContain('[^1]:');

    const canvas = exportDeskToJsonCanvas({
      desk: seed.desk,
      folios: seed.folios,
      placements: seed.placements,
      threads: seed.threads,
      leavesById
    });
    expect(Array.isArray(canvas.nodes)).toBe(true);
    expect(Array.isArray(canvas.edges)).toBe(true);
  });

  it('respects spine thread ordering even against left-to-right spatial order and flags cycles', () => {
    const seed = createWelcomeSeed(1);
    const leavesById = new Map(seed.leaves.map((l) => [l.id, l]));
    // Reverse spine: place-2 -> place-1
    const reversed = seed.threads.map((t) =>
      t.id === 'thread-spine-1' ? { ...t, fromId: 'place-2', toId: 'place-1' } : t
    );
    const proj = projectDeskToManuscript({
      desk: seed.desk,
      placements: seed.placements,
      folios: seed.folios,
      threads: reversed,
      leavesById
    });
    expect(proj.flatBody[0]!.placement.id).toBe('place-2');
    expect(proj.flatBody[1]!.placement.id).toBe('place-1');

    // Add reverse edge to create cycle
    const cyclic = [...reversed, { ...seed.threads[0]!, id: 'cyc', fromId: 'place-1', toId: 'place-2' }];
    const projCyc = projectDeskToManuscript({
      desk: seed.desk,
      placements: seed.placements,
      folios: seed.folios,
      threads: cyclic,
      leavesById
    });
    expect(projCyc.hasSpineCycle).toBe(true);
  });

  it('resolves overlapping marginalia vertically without overlap', () => {
    const laid = solveMarginaliaLayout(
      [
        { id: 'a', anchorTop: 100, height: 120 },
        { id: 'b', anchorTop: 130, height: 80 },
        { id: 'c', anchorTop: 500, height: 60 }
      ],
      16
    );
    expect(laid).toEqual([
      { id: 'a', top: 100 },
      { id: 'b', top: 236 },
      { id: 'c', top: 500 }
    ]);
  });

  it('sanitizes Windows reserved device names and normalizes to NFC', () => {
    expect(sanitizeFilename('CON', 'md')).toBe('CON_.md');
    expect(sanitizeFilename('aux', 'json')).toBe('aux_.json');
    expect(sanitizeFilename('a/b:c*d?.', 'md')).toBe('a b c d.md');
    expect(countMixedText('你好 world 2026')).toEqual({ cjk: 2, latinWords: 2 });
  });
});

describe('UndoStack', () => {
  it('groups recorded commands atomically and discards redo branch on new commit', () => {
    const stack = new UndoStack(50);
    let x = 0;
    let y = 0;
    stack.record('move', (add) => {
      add({ undo: () => (x = 0), redo: () => (x = 10) });
      add({ undo: () => (y = 0), redo: () => (y = 20) });
      x = 10;
      y = 20;
    });
    expect(stack.getSnapshot().canUndo).toBe(true);
    stack.undo();
    expect([x, y]).toEqual([0, 0]);
    stack.redo();
    expect([x, y]).toEqual([10, 20]);
    stack.undo();
    stack.push({ undo: () => (x = 0), redo: () => (x = 99) }, 'jump');
    x = 99;
    expect(stack.getSnapshot().canRedo).toBe(false);
  });
});

describe('Phase 3: graph, tags, backlinks & Daybook calendar', () => {
  it('extracts wiki links and inline tags while skipping code, URLs, headings, and hex colors', () => {
    const md = [
      '# 一级标题不算标签',
      '正文包含 #知识管理 与 #React/19 以及 [[目标卡片|别名]] 和 [[未建卡片]]。',
      '忽略 https://example.com#section、#ff00aa、#1234、`#inline-code` 与 `[[ignored]]`。',
      '```ts',
      'const x = "#fenced"; // [[fenced-link]]',
      '```'
    ].join('\n');
    expect(extractInlineTags(md)).toEqual(['知识管理', 'React/19']);
    expect(extractWikiLinks(md).map((l) => [l.target, l.alias])).toEqual([
      ['目标卡片', '别名'],
      ['未建卡片', null]
    ]);
  });

  it('builds incoming backlinks and outgoing link resolution across welcome seed', () => {
    const seed = createWelcomeSeed(1);
    const idx = buildBacklinksIndex(seed.leaves);
    expect(idx.outgoing.get('leaf-welcome-1')?.[0]?.resolvedLeafId).toBe('leaf-welcome-3');
    expect(idx.incoming.get('leaf-welcome-3')?.map((b) => b.sourceLeafId)).toEqual(['leaf-welcome-1']);
  });

  it('formats local Daybook dates and produces a 42-cell Monday-first calendar grid', () => {
    expect(formatDaybookDate(new Date(2026, 11, 18))).toBe('2026-12-18');
    const grid = getMonthCalendarGrid(2026, 11); // Dec 2026 starts Tuesday
    expect(grid).toHaveLength(42);
    expect(grid[0]?.inMonth).toBe(false); // Mon Nov 30
    expect(grid[1]).toEqual({ iso: '2026-12-01', day: 1, inMonth: true });
    expect(grid.filter((c) => c.inMonth)).toHaveLength(31);
  });
});

describe('Phase 3: annotations, rotation & SSRF IP validator', () => {
  it('round-trips normalized rects across 0/90/180/270 rotations and produces ordered sort keys', () => {
    const orig = { x: 0.12, y: 0.25, width: 0.4, height: 0.08 };
    for (const rot of [0, 90, 180, 270] as const) {
      const view = rotateNormalizedRect(orig, rot);
      const back = unrotateNormalizedRect(view, rot);
      expect(back.x).toBeCloseTo(orig.x, 6);
      expect(back.y).toBeCloseTo(orig.y, 6);
      expect(back.width).toBeCloseTo(orig.width, 6);
      expect(back.height).toBeCloseTo(orig.height, 6);
    }
    const k1 = computeAnnotationSortKey(1, [{ x: 0.1, y: 0.2, width: 0.2, height: 0.05 }]);
    const k2 = computeAnnotationSortKey(1, [{ x: 0.1, y: 0.8, width: 0.2, height: 0.05 }]);
    const k3 = computeAnnotationSortKey(12, [{ x: 0.05, y: 0.05, width: 0.2, height: 0.05 }]);
    expect(k1 < k2).toBe(true);
    expect(k2 < k3).toBe(true);
  });

  it('allows only global unicast IPs and rejects private, loopback, metadata, octal, and mapped v6', () => {
    for (const ok of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '::ffff:8.8.8.8']) {
      expect(isPublicIpAddress(ok), `expected public: ${ok}`).toBe(true);
    }
    for (const bad of [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '224.0.0.1',
      '255.255.255.255',
      '0177.0.0.1',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '64:ff9b::10.0.0.1',
      'fc00::1',
      'fd12::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '2002:7f00:1::1'
    ]) {
      expect(isPublicIpAddress(bad), `expected blocked: ${bad}`).toBe(false);
    }
  });
});

describe('Phase 3: mindmap projection', () => {
  it('projects welcome seed folios and spine hierarchy, breaks cycles, and supports collapsing', () => {
    const seed = createWelcomeSeed(1);
    const leavesById = new Map(seed.leaves.map((l) => [l.id, l]));
    const mm = projectDeskToMindmap({
      desk: seed.desk,
      folios: seed.folios,
      placements: seed.placements,
      threads: seed.threads,
      leavesById
    });
    // 1 desk + 2 folios + 5 included placements (excluded playground widget stays off mindmap)
    expect(mm.nodes).toHaveLength(8);
    expect(mm.edges).toHaveLength(7);
    const p1 = mm.nodes.find((n) => n.id === 'place:place-1')!;
    const p2 = mm.nodes.find((n) => n.id === 'place:place-2')!;
    expect(p2.depth).toBe(p1.depth + 1); // spine child of place-1
    expect(p2.x).toBeGreaterThan(p1.x + p1.width);

    // Collapsing folio-intro hides its 3 member cards
    const collapsed = projectDeskToMindmap({
      desk: seed.desk,
      folios: seed.folios,
      placements: seed.placements,
      threads: seed.threads,
      leavesById,
      collapsedIds: new Set(['folio:folio-intro'])
    });
    expect(collapsed.nodes).toHaveLength(5);
    expect(collapsed.nodes.find((n) => n.id === 'folio:folio-intro')?.hiddenChildCount).toBe(3);

    // Pure cycle should not loop infinitely
    const cyclic = [...seed.threads, { ...seed.threads[0]!, id: 'rev', fromId: 'place-2', toId: 'place-1' }];
    const mmCyc = projectDeskToMindmap({
      desk: seed.desk,
      folios: seed.folios,
      placements: seed.placements,
      threads: cyclic,
      leavesById
    });
    expect(mmCyc.nodes).toHaveLength(8);
  });
});

describe('Phase 4: Interactive Leaf sandbox & DataField DAG', () => {
  it('instruments braced, braceless, and do-while loops while leaving strings/comments untouched', () => {
    const src = `
      const s = "while (true) {}";
      // for (;;) {}
      while (true) { x++; }
      for (let i = 0; i < 10; i++) y++;
      do { z++; } while (false);
    `;
    const guarded = instrumentInfiniteLoopGuard(src, '__G();');
    expect(guarded).toContain('"while (true) {}"');
    expect(guarded).toContain('// for (;;) {}');
    expect((guarded.match(/__G\(\);/g) ?? []).length).toBe(3);
  });

  it('compiles all starter widget templates and rejects eval / Function / dynamic import', () => {
    for (const tpl of WIDGET_TEMPLATES) {
      const res = compileInteractiveWidget(tpl.code);
      expect(res.ok, tpl.id).toBe(true);
    }
    expect(compileInteractiveWidget('function App(){ eval("1"); return null; }').ok).toBe(false);
    expect(compileInteractiveWidget('function App(){ return new Function("1")(); }').ok).toBe(false);
    expect(compileInteractiveWidget('function App(){ import("x"); return null; }').ok).toBe(false);
  });

  it('evaluates DataField DAG formulas in topological order and detects cycles without eval', () => {
    const res = resolveDataFieldDag({
      total: '=round(sub * (1 + tax), 2)',
      sub: '=price * qty',
      price: 50,
      qty: 3,
      tax: 0.1,
      a: '=b + 1',
      b: '=a + 1'
    });
    expect(res.values.sub).toBe(150);
    expect(res.values.total).toBe(165);
    expect(res.errors.total).toBeUndefined();
    expect(res.errors.a).toContain('循环');
    expect(res.errors.b).toContain('循环');
  });
});

describe('Phase 4: defineOperation & AgentBudget hard guard', () => {
  it('exports valid OpenAI and MCP tool schemas and auto-stamps createdBy=ai', async () => {
    expect(operationsToOpenAiTools().length).toBeGreaterThanOrEqual(10);
    expect(operationsToMcpTools().length).toBe(operationsToOpenAiTools().length);

    let capturedActor = '';
    const budget = new AgentBudget({ maxSteps: 2, maxTotalTokens: 1000, maxWriteOps: 1, maxDurationMs: 5000 });
    budget.consumeStep();
    const res = await invokeOperation(
      'create_leaf',
      { contentMd: '## AI Note' },
      {
        actor: 'ai',
        adapter: {
          listDesks: async () => [],
          getDeskOverview: async () => ({}),
          readManuscript: async () => ({ title: '', markdown: '' }),
          searchLeaves: async () => [],
          getLeaf: async () => null,
          createLeaf: async (inp) => {
            capturedActor = inp.createdBy;
            return { leafId: 'l-ai', title: 'AI Note' };
          },
          updateLeaf: async () => ({ ok: true, leafId: '' }),
          createFolio: async () => ({ folioId: 'f', title: '' }),
          connectNodes: async () => ({ threadId: 't' }),
          listSources: async () => [],
          captureScreenshot: async () => ({ available: false })
        }
      },
      budget
    );
    expect(capturedActor).toBe('ai');
    expect((res as { leafId: string }).leafId).toBe('l-ai');

    // Second write hits maxWriteOps=1
    await expect(
      invokeOperation('create_leaf', { contentMd: '## Second' }, { actor: 'ai', adapter: {} as never }, budget)
    ).rejects.toThrow(BudgetExceededError);

    // Token and step limits trip immediately
    expect(() => budget.recordTokens(600, 500)).toThrow(BudgetExceededError);
    let now = 1000;
    const b2 = new AgentBudget({ maxSteps: 1, maxDurationMs: 500 }, () => now);
    b2.consumeStep();
    expect(() => b2.consumeStep()).toThrow(BudgetExceededError);
    const b3 = new AgentBudget({ maxSteps: 5, maxDurationMs: 100 }, () => now);
    now = 1200;
    expect(() => b3.consumeStep()).toThrow(BudgetExceededError);
  });
});

describe('Bidirectional JSON Canvas 1.0 & Markdown import', () => {
  it('round-trips exported JSON Canvas with fresh UUIDs and supports standard link/file nodes', () => {
    const seed = createWelcomeSeed(100);
    const leavesById = new Map(seed.leaves.map((l) => [l.id, l]));
    const exported = exportDeskToJsonCanvas({
      desk: seed.desk,
      folios: seed.folios,
      placements: seed.placements,
      threads: seed.threads,
      leavesById
    });

    const first = importJsonCanvasToDesk(exported, 'fallback', 200);
    const second = importJsonCanvasToDesk(exported, 'fallback', 201);

    expect(first.desk.title).toBe(seed.desk.title);
    expect(first.desk.id).not.toBe(seed.desk.id);
    expect(first.desk.id).not.toBe(second.desk.id);
    expect(first.folios).toHaveLength(seed.folios.length);
    expect(first.leaves).toHaveLength(seed.leaves.length);
    expect(first.placements).toHaveLength(seed.placements.length);
    expect(first.threads).toHaveLength(seed.threads.length);

    // Zero ID collisions across repeated imports
    const firstIds = new Set([
      first.desk.id,
      ...first.folios.map((f) => f.id),
      ...first.leaves.map((l) => l.id),
      ...first.placements.map((p) => p.id),
      ...first.threads.map((t) => t.id)
    ]);
    for (const id of [
      second.desk.id,
      ...second.folios.map((f) => f.id),
      ...second.leaves.map((l) => l.id),
      ...second.placements.map((p) => p.id),
      ...second.threads.map((t) => t.id)
    ]) {
      expect(firstIds.has(id)).toBe(false);
    }

    // Preserves folio membership and thread kinds
    const attached = first.placements.filter((p) => p.folioId !== null);
    expect(attached.length).toBeGreaterThan(0);
    const folioIdSet = new Set(first.folios.map((f) => f.id));
    for (const p of attached) expect(folioIdSet.has(p.folioId!)).toBe(true);
    expect(first.threads.filter((t) => t.kind === 'spine').length).toBe(
      seed.threads.filter((t) => t.kind === 'spine').length
    );
    expect(first.threads.filter((t) => t.kind === 'reference').length).toBe(
      seed.threads.filter((t) => t.kind === 'reference').length
    );

    // Standard third-party JSON Canvas (color mapping, geometric containment, link & file nodes)
    const thirdParty = importJsonCanvasToDesk({
      nodes: [
        { id: 'g1', type: 'group', x: -500, y: -300, width: 600, height: 400, label: '外部分组', color: '4' },
        { id: 'n1', type: 'link', x: -450, y: -220, width: 260, height: 120, url: 'https://example.org', color: '1' },
        { id: 'n2', type: 'file', x: 300, y: 100, width: 260, height: 120, file: 'notes/ref.pdf', subpath: '#page=2' }
      ],
      edges: [
        { id: 'e1', fromNode: 'n1', toNode: 'n2', toEnd: 'arrow', label: '引申' },
        { id: 'e2', fromNode: 'n2', toNode: 'g1', toEnd: 'none' }
      ]
    });
    expect(thirdParty.folios[0]!.tint).toBe('bamboo');
    expect(thirdParty.placements[0]!.tint).toBe('camellia');
    expect(thirdParty.placements[0]!.folioId).toBe(thirdParty.folios[0]!.id);
    expect(thirdParty.placements[1]!.folioId).toBeNull();
    expect(thirdParty.leaves[0]!.contentMd).toContain('https://example.org');
    expect(thirdParty.leaves[1]!.contentMd).toContain('notes/ref.pdf#page=2');
    expect(thirdParty.threads[0]!.kind).toBe('spine');
    expect(thirdParty.threads[1]!.kind).toBe('reference');

    expect(() => importJsonCanvasToDesk({ nodes: [{ id: 'bad', type: 'unknown' }] })).toThrow();
  });

  it('splits Markdown on ATX ## headings outside code fences and extracts frontmatter title', () => {
    const md = [
      '---',
      'title: "测试笔记"',
      '---',
      '',
      '# 忽略的二级标题',
      '',
      '引言段落。',
      '',
      '## 第一节',
      '```md',
      '## 代码块内不应拆分',
      '```',
      '',
      '## 第二节',
      '收尾内容。'
    ].join('\n');
    const bundle = importMarkdownToDesk('paper.md', md, 300);
    expect(bundle.desk.title).toBe('测试笔记');
    expect(bundle.leaves).toHaveLength(3);
    expect(bundle.leaves[1]!.contentMd).toContain('## 代码块内不应拆分');
    expect(bundle.threads).toHaveLength(2);
    expect(bundle.threads.every((t) => t.kind === 'spine')).toBe(true);

    const single = importMarkdownToDesk('solo.md', '只有一段正文，没有二级标题。', 301);
    expect(single.desk.title).toBe('solo');
    expect(single.leaves).toHaveLength(1);
    expect(single.threads).toHaveLength(0);
  });

  it('bulk-loads 10,000 items into SpatialIndex via STR loadMany and queries accurately', () => {
    const idx = new SpatialIndex();
    const entries = Array.from({ length: 10000 }, (_, i) => ({
      kind: 'placement' as const,
      id: `p-${i}`,
      rect: { x: (i % 100) * 350, y: Math.floor(i / 100) * 210, width: 300, height: 160 }
    }));
    idx.loadMany(entries);
    expect(idx.size).toBe(10000);
    const hits = idx.queryRect({ x: 3400, y: 2000, width: 500, height: 300 });
    expect(hits.some((h) => h.id === 'p-1010')).toBe(true);
    expect(hits.length).toBeLessThan(12);
    // Re-loading an existing key replaces without duplicating
    idx.loadMany([{ kind: 'placement', id: 'p-1010', rect: { x: 0, y: 0, width: 100, height: 100 } }]);
    expect(idx.size).toBe(10000);
  });

  it('binds named export default function widgets and preserves cyclic folios in Mindmap projection', () => {
    const compiled = compileInteractiveWidget(
      'export default function Counter() { return <select value="b"><option value="a">A</option><option value="b">B</option></select>; }'
    );
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.compiledJs).toContain('const __CureDefault = function Counter');
    }

    const seed = createWelcomeSeed(400);
    const desk = seed.desk;
    const f1 = {
      id: 'f-cyc-1',
      deskId: desk.id,
      parentFolioId: 'f-cyc-2',
      title: '循环组 A',
      tint: 'default' as const,
      x: 0,
      y: 0,
      width: 300,
      height: 200,
      isCollapsed: false,
      orderKey: 'a0',
      zIndex: 1,
      deletedAtHlc: null
    };
    const f2 = {
      id: 'f-cyc-2',
      deskId: desk.id,
      parentFolioId: 'f-cyc-1',
      title: '循环组 B',
      tint: 'default' as const,
      x: 400,
      y: 0,
      width: 300,
      height: 200,
      isCollapsed: false,
      orderKey: 'a1',
      zIndex: 2,
      deletedAtHlc: null
    };
    const proj = projectDeskToMindmap({
      desk,
      folios: [f1, f2],
      placements: [],
      threads: [],
      leavesById: new Map()
    });
    const labels = proj.nodes.map((n) => n.label);
    expect(labels).toContain('循环组 A');
    expect(labels).toContain('循环组 B');
  });
});
