import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/core';
import { DOMParser as PMDOMParser, DOMSerializer as PMDOMSerializer } from '@tiptap/pm/model';
import { parseHTML } from 'linkedom';
import * as Y from 'yjs';
import { prosemirrorToYXmlFragment, yXmlFragmentToProsemirror } from 'y-prosemirror';
import type { Leaf } from '@cure/core';
import { createCureEditorSchemaExtensions } from '../academicExtensions';
import {
  SLASH_ITEMS,
  buildCitationSuggestions,
  buildSlashSuggestions,
  buildTagSuggestions,
  buildWikiLinkSuggestions,
  detectAutocompleteTrigger
} from '../EditorAutocompleteMenu';
import { ensureKatexLoaded, renderMathWithFallback } from '../katexRenderer';
import { htmlToMarkdown, markdownToHtml } from '../markdownCodec';
import { parseEditorWikiLink, sanitizeEditorImageSrc } from '../wikiLinkUtils';

const schema = getSchema(createCureEditorSchemaExtensions());

/**
 * Full end-to-end referee pipeline matching double-click editing + multi-device Yjs sync:
 * `Markdown -> markdownToHtml -> ProseMirror Schema DOMParser -> Yjs Y.Doc binary update -> Remote Y.Doc -> ProseMirror Node -> DOMSerializer -> htmlToMarkdown`.
 */
function roundTripThroughTiptapAndYjs(markdown: string): string {
  const inputHtml = markdownToHtml(markdown);
  const { document: domDoc } = parseHTML(`<!doctype html><html><body>${inputHtml}</body></html>`);
  const pmDoc = PMDOMParser.fromSchema(schema).parse(domDoc.body);

  // Persist into Yjs XmlFragment & replicate across a binary Y.Doc sync boundary
  const localYDoc = new Y.Doc();
  const remoteYDoc = new Y.Doc();
  try {
    prosemirrorToYXmlFragment(pmDoc, localYDoc.getXmlFragment('content'));
    const binaryUpdate = Y.encodeStateAsUpdate(localYDoc);
    Y.applyUpdate(remoteYDoc, binaryUpdate);

    const syncedPmDoc = yXmlFragmentToProsemirror(schema, remoteYDoc.getXmlFragment('content'));
    const { document: outDom } = parseHTML('<!doctype html><html><body></body></html>');
    const serializedFrag = PMDOMSerializer.fromSchema(schema).serializeFragment(
      syncedPmDoc.content,
      { document: outDom as unknown as Document }
    );
    outDom.body.appendChild(serializedFrag);
    return htmlToMarkdown(outDom.body.innerHTML);
  } finally {
    localYDoc.destroy();
    remoteYDoc.destroy();
  }
}

function makeTestLeaf(overrides: Partial<Leaf> & { id: string; title: string; contentMd: string }): Leaf {
  return {
    id: overrides.id,
    title: overrides.title,
    contentMd: overrides.contentMd,
    plainText: overrides.plainText ?? overrides.contentMd,
    tags: overrides.tags ?? [],
    status: overrides.status ?? 'note',
    sourceId: overrides.sourceId ?? null,
    sourcePage: overrides.sourcePage ?? null,
    sourceAnnotationId: overrides.sourceAnnotationId ?? null,
    daybookDate: overrides.daybookDate ?? null,
    createdBy: overrides.createdBy ?? 'user',
    kind: overrides.kind ?? 'note',
    widgetCode: overrides.widgetCode ?? '',
    widgetData: overrides.widgetData ?? {},
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    deletedAtHlc: overrides.deletedAtHlc ?? null
  };
}

describe('Cure v0.4.0 Lossless Academic Block Editor & Autocomplete Suite', () => {
  it('round-trips GFM tables with alignments, inline formatting, math, and [[卡片#小节|别名]] through Tiptap & Yjs', () => {
    const md = [
      '## 实验结果对比',
      '',
      '| 模型方案 | 收敛复杂度 | 对照卡片 | 误差上界 |',
      '| :--- | :---: | --- | ---: |',
      '| **基准方案** | `O(n log n)` | [[收敛定理_v2#2.1 采样上界\\|采样上界]] | $10^{-3}$ |',
      '| ==改进方案== | $\\|x_t - x^*\\|_2 \\le \\epsilon$ | [[实验记录#对照组A]] | $2.5 \\times 10^{-5}$ |'
    ].join('\n');

    const out = roundTripThroughTiptapAndYjs(md);

    expect(out).toContain('| 模型方案 | 收敛复杂度 | 对照卡片 | 误差上界 |');
    expect(out).toContain('| :--- | :---: | --- | ---: |');
    expect(out).toContain('**基准方案**');
    expect(out).toContain('`O(n log n)`');
    expect(out).toContain('[[收敛定理_v2#2.1 采样上界\\|采样上界]]');
    expect(out).toContain('==改进方案==');
    expect(out).toContain('$\\|x_t - x^*\\|_2 \\le \\epsilon$');
    expect(out).toContain('$2.5 \\times 10^{-5}$');

    // Second pass idempotency check (re-opening and saving again produces identical Markdown!)
    const outSecondPass = roundTripThroughTiptapAndYjs(out);
    expect(outSecondPass).toBe(out);
  });

  it('preserves inline cure-blob:// figure embeds and strips unsafe image schemes across Tiptap & Yjs', () => {
    const shaA = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const shaB = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const md = [
      '### 图表摘录卡片',
      '',
      `![第 3 页图表摘录](cure-blob://vault/${shaA})`,
      '',
      `正文内嵌示意图 ![模型结构](cure-blob://${shaB}?type=image%2Fpng) 与外部参考图 ![架构](https://example.com/arch.png "系统架构")。`
    ].join('\n');

    const out = roundTripThroughTiptapAndYjs(md);
    expect(out).toContain(`![第 3 页图表摘录](cure-blob://vault/${shaA})`);
    expect(out).toContain(`![模型结构](cure-blob://${shaB}?type=image%2Fpng)`);
    expect(out).toContain('![架构](https://example.com/arch.png "系统架构")');
    expect(roundTripThroughTiptapAndYjs(out)).toBe(out);

    // Reject non-whitelisted schemes or malformed blob hashes
    expect(sanitizeEditorImageSrc('not-allowed-scheme:alert(1)')).toBeNull();
    expect(sanitizeEditorImageSrc('cure-blob://not-a-valid-sha256')).toBeNull();
    expect(sanitizeEditorImageSrc('file:///C:/Windows/win.ini')).toBeNull();
  });

  it('round-trips inline & multi-line LaTeX math losslessly and renders offline KaTeX HTML+MathML', async () => {
    const md = [
      '设能量关系满足 $E = mc^2$，且当 $\\alpha_1 * \\beta_2 + \\gamma_{i,j} < \\delta$ 时成立：',
      '',
      '$$',
      '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
      '$$',
      '',
      '日常预算记录：本月服务器成本 $10 in region A and $20 in region B，合计 $ 30。'
    ].join('\n');

    const out = roundTripThroughTiptapAndYjs(md);
    expect(out).toContain('$E = mc^2$');
    expect(out).toContain('$\\alpha_1 * \\beta_2 + \\gamma_{i,j} < \\delta$');
    expect(out).toContain('$$\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$');
    // Currency amounts must remain plain prose, not math nodes
    expect(out).toContain('$10 in region A and $20 in region B');

    const katex = await ensureKatexLoaded();
    expect(katex).not.toBeNull();

    const staticHtml = markdownToHtml(md, { renderStaticEnhancements: true });
    expect(staticHtml).toContain('class="katex"');
    expect(staticHtml).toContain('<math');
    expect(renderMathWithFallback('\\sum_{k=1}^n k = \\frac{n(n+1)}{2}', true)).toContain('katex-display');
  });

  it('round-trips GFM [!NOTE|TIP|IMPORTANT|WARNING|CAUTION] callout blocks while keeping plain blockquotes distinct', () => {
    const md = [
      '> [!IMPORTANT] 收敛性前提条件',
      '> 当步长满足 $\\eta_t < \\frac{1}{L}$ 时，详见 [[梯度下降#步长上界|步长上界]]。',
      '>',
      '> - 条件一：目标函数 $L$-光滑',
      '> - 条件二：方差有界 $\\sigma^2 < \\infty$',
      '',
      '> 这是一段普通的文献原文引用，不应被识别为提示块。'
    ].join('\n');

    const out = roundTripThroughTiptapAndYjs(md);
    expect(out).toContain('> [!IMPORTANT] 收敛性前提条件');
    expect(out).toContain('$\\eta_t < \\frac{1}{L}$');
    expect(out).toContain('[[梯度下降#步长上界|步长上界]]');
    expect(out).toContain('> 这是一段普通的文献原文引用，不应被识别为提示块。');
    expect(roundTripThroughTiptapAndYjs(out)).toBe(out);

    const staticHtml = markdownToHtml(md, { renderStaticEnhancements: true });
    expect(staticHtml).toContain('data-callout="IMPORTANT"');
    expect(staticHtml).toContain('重点');
    expect(staticHtml).toContain('<blockquote>');

    // Simulate NodeView `updateAttributes` (unfocused DOM input blur/badge click) -> Y.Doc update -> Markdown flush
    const { document: domDoc } = parseHTML(`<!doctype html><html><body>${markdownToHtml(md)}</body></html>`);
    let pmDoc = PMDOMParser.fromSchema(schema).parse(domDoc.body);
    const firstBlock = pmDoc.firstChild!;
    expect(firstBlock.type.name).toBe('callout');
    pmDoc = pmDoc.type.create(null, [
      firstBlock.type.create({ calloutType: 'WARNING', title: '更新后的提示标题' }, firstBlock.content),
      ...Array.from({ length: pmDoc.childCount - 1 }, (_, idx) => pmDoc.child(idx + 1))
    ]);
    const yDoc = new Y.Doc();
    let capturedUpdates = 0;
    yDoc.on('update', (_u: Uint8Array, origin: unknown) => {
      if (origin !== 'hydration' && origin !== 'remote-sync') capturedUpdates += 1;
    });
    prosemirrorToYXmlFragment(pmDoc, yDoc.getXmlFragment('content'));
    expect(capturedUpdates).toBeGreaterThan(0);
    const syncedPm = yXmlFragmentToProsemirror(schema, yDoc.getXmlFragment('content'));
    const { document: outDom } = parseHTML('<!doctype html><html><body></body></html>');
    outDom.body.appendChild(
      PMDOMSerializer.fromSchema(schema).serializeFragment(syncedPm.content, {
        document: outDom as unknown as Document
      })
    );
    const updatedMd = htmlToMarkdown(outDom.body.innerHTML);
    expect(updatedMd).toContain('> [!WARNING] 更新后的提示标题');
    yDoc.destroy();
  });

  it('protects code blocks & inline code from false math, callout, highlight, or WikiLink transformations', () => {
    const md = [
      '行内代码示例：`const expr = "$E=mc^2$ [[不解析]] ==不高亮==";` 以及正常双链 [[架构总览#模块划分|模块划分]] 与 #课题/方法论 标签。',
      '',
      '```markdown',
      '> [!WARNING] 代码块内的提示语法保持原样',
      '$$\\int_0^1 f(x)dx$$',
      '[[代码块内双链_保持原样]]',
      '```'
    ].join('\n');

    const out = roundTripThroughTiptapAndYjs(md);
    expect(out).toContain('`const expr = "$E=mc^2$ [[不解析]] ==不高亮==";`');
    expect(out).toContain('[[架构总览#模块划分|模块划分]]');
    expect(out).toContain('#课题/方法论');
    expect(out).toContain('```markdown\n> [!WARNING] 代码块内的提示语法保持原样\n$$\\int_0^1 f(x)dx$$\n[[代码块内双链_保持原样]]\n```');

    const staticHtml = markdownToHtml(md, { renderStaticEnhancements: true });
    expect(staticHtml).toContain('data-wikilink="架构总览#模块划分"');
    expect(staticHtml).toContain('data-wikilink-section="模块划分"');
  });

  it('parses [[卡片#小节|别名]], exposes 公式/表格/提示块 slash commands, and ranks [[ & # autocomplete at 10x scale', () => {
    expect(parseEditorWikiLink('神经网络#反向传播|链式法则')).toEqual({
      rawTarget: '神经网络#反向传播',
      title: '神经网络',
      section: '反向传播',
      alias: '链式法则',
      displayLabel: '链式法则'
    });
    expect(parseEditorWikiLink('神经网络#反向传播')?.displayLabel).toBe('神经网络 · 反向传播');

    // Slash commands include 公式, 表格, 提示块
    const slashLabels = SLASH_ITEMS.map((i) => i.label);
    expect(slashLabels).toContain('公式');
    expect(slashLabels).toContain('表格');
    expect(slashLabels).toContain('提示块');
    expect(buildSlashSuggestions('公式')[0]?.label).toBe('公式');
    expect(buildSlashSuggestions('table')[0]?.label).toBe('表格');
    expect(buildSlashSuggestions('提示')[0]?.label).toBe('提示块');

    // Trigger detection accuracy
    expect(detectAutocompleteTrigger('参见 [[研究方法#样本')).toEqual({
      kind: 'wikilink',
      query: '研究方法#样本',
      replaceLength: 9
    });
    expect(detectAutocompleteTrigger('归档至 #课题/定量')).toEqual({
      kind: 'tag',
      query: '课题/定量',
      replaceLength: 6
    });
    // Bare `#` at column 0 must NOT hijack ATX heading typing; `#课` at column 0 MUST trigger tag completion
    expect(detectAutocompleteTrigger('#')).toBeNull();
    expect(detectAutocompleteTrigger('## ')).toBeNull();
    expect(detectAutocompleteTrigger('#课题')?.kind).toBe('tag');
    expect(detectAutocompleteTrigger('今天整理 #')?.kind).toBe('tag');

    // Build 600 realistic cards with hierarchical tags and H1-H3 headings (10x scale benchmark)
    const leaves: Leaf[] = [
      makeTestLeaf({
        id: 'leaf-method',
        title: '定量研究方法',
        contentMd: '# 定量研究方法\n\n## 样本筛选标准\n\n```python\n# 代码注释不应识别为小节\n```\n\n### 稳健性检验\n内容 #课题/方法/定量',
        tags: ['课题/实证'],
        updatedAt: 1_700_000_500_000
      })
    ];
    for (let i = 0; i < 600; i++) {
      leaves.push(
        makeTestLeaf({
          id: `leaf-${i}`,
          title: `文献笔记 ${i}`,
          contentMd: `## 文献笔记 ${i}\n\n### 实验设置 ${i}\n摘录内容 #课题/文献/批次${i % 6}`,
          updatedAt: 1_700_000_000_000 + i
        })
      );
    }

    const t0 = performance.now();
    const cardHits = buildWikiLinkSuggestions(leaves, '定量', 'current-leaf');
    const sectionHits = buildWikiLinkSuggestions(leaves, '定量研究方法#稳健', 'current-leaf');
    const crossSectionHits = buildWikiLinkSuggestions(leaves, '样本筛选', 'current-leaf');
    const tagHits = buildTagSuggestions(leaves, '课题/方法');
    const elapsedMs = performance.now() - t0;

    expect(cardHits[0]?.label).toBe('定量研究方法');
    expect(cardHits[0]?.badge).toBe('#3节'); // skips `# 代码注释` inside fenced python block!
    expect(sectionHits).toHaveLength(1);
    expect(sectionHits[0]?.label).toBe('# 稳健性检验');
    expect(sectionHits[0]?.detail).toBe('定量研究方法');
    expect(crossSectionHits.some((item) => item.label.includes('#样本筛选标准'))).toBe(true);
    expect(tagHits[0]?.label).toBe('#课题/方法');
    expect(tagHits.some((item) => item.label === '#课题/方法/定量')).toBe(true);
    expect(elapsedMs).toBeLessThan(120);
  });

  it('round-trips ![[卡片#小节]] transclusions & [@citekey, p. N] citations, guards A -> B -> A cycles, and ranks ![[ & @ autocomplete', () => {
    const md = [
      '本文先嵌入核心方法小节：',
      '',
      '![[定量研究方法#稳健性检验]]',
      '',
      '并依据注意力机制 [@vaswani2017attention, p. 4; @费孝通1948乡土, 第 12 页] 验证结论。'
    ].join('\n');

    const out = roundTripThroughTiptapAndYjs(md);
    expect(out).toContain('![[定量研究方法#稳健性检验]]');
    expect(out).toContain('[@vaswani2017attention, p. 4; @费孝通1948乡土, 第 12 页]');
    expect(roundTripThroughTiptapAndYjs(out)).toBe(out);

    // Cycle-guarded static transclusion expansion (`leaf-a -> leaf-b -> leaf-a`) + diamond reuse (`leaf-shared`)
    const sharedLeaf = makeTestLeaf({
      id: 'leaf-shared',
      title: '公共定义',
      contentMd: '### 符号约定\n设样本空间为 $\\Omega$。'
    });
    const leafA = makeTestLeaf({
      id: 'leaf-a',
      title: '卡片甲',
      contentMd: '## 甲的主体\n![[卡片乙#乙的小节]]\n\n![[公共定义#符号约定]]'
    });
    const leafB = makeTestLeaf({
      id: 'leaf-b',
      title: '卡片乙',
      contentMd: '## 乙的小节\n乙引用了公共定义：\n\n![[公共定义#符号约定]]\n\n并尝试反向嵌入甲：\n\n![[卡片甲]]'
    });
    const vaultLeaves = new Map([
      [sharedLeaf.id, sharedLeaf],
      [leafA.id, leafA],
      [leafB.id, leafB]
    ]);

    const staticHtml = markdownToHtml(leafA.contentMd, {
      renderStaticEnhancements: true,
      transclusionContext: {
        leaves: vaultLeaves,
        currentLeafId: leafA.id,
        ancestorLeafIds: new Set([leafA.id]),
        depth: 0,
        maxDepth: 3
      }
    });
    // Never degrades `![[...]]` into `!<span class="cure-wikilink">`
    expect(staticHtml).not.toContain('!<span class="cure-wikilink"');
    expect(staticHtml).toContain('乙引用了公共定义');
    // Diamond reuse of `公共定义#符号约定` succeeds in both branches while `卡片甲` cycle is intercepted!
    expect(staticHtml.match(/设样本空间为/g)?.length).toBe(2);
    expect(staticHtml).toContain('循环嵌入已拦截');

    // Static citation chip emission
    const citeHtml = markdownToHtml('参见 [@vaswani2017attention, p. 4] 的推导。', {
      renderStaticEnhancements: true
    });
    expect(citeHtml).toContain('class="cure-citation-chip"');
    expect(citeHtml).toContain('data-citekey="vaswani2017attention"');
    expect(citeHtml).toContain('data-cite-locator="p. 4"');

    // Trigger detection for `![[` and `@` / `[@` (Chinese prose, multi-cite clusters, rejecting emails)
    expect(detectAutocompleteTrigger('嵌入 ![[定量研究#稳健')).toEqual({
      kind: 'transclusion',
      query: '定量研究#稳健',
      replaceLength: 10
    });
    expect(detectAutocompleteTrigger('参见 [@vaswani')).toEqual({
      kind: 'citation',
      query: 'vaswani',
      replaceLength: 9,
      hasLeadingBracket: true
    });
    expect(detectAutocompleteTrigger('如文献[@vaswani')).toEqual({
      kind: 'citation',
      query: 'vaswani',
      replaceLength: 9,
      hasLeadingBracket: true
    });
    expect(detectAutocompleteTrigger('如文献@vaswani')).toEqual({
      kind: 'citation',
      query: 'vaswani',
      replaceLength: 8,
      hasLeadingBracket: false
    });
    expect(detectAutocompleteTrigger('[@vaswani2017; @he')).toEqual({
      kind: 'citation',
      query: 'he',
      replaceLength: 3,
      hasLeadingBracket: false,
      inCitationCluster: true
    });
    expect(detectAutocompleteTrigger('联系 author@university.edu')).toBeNull();
    expect(detectAutocompleteTrigger('user@example.com')).toBeNull();

    const transHits = buildWikiLinkSuggestions(vaultLeaves.values(), '公共定义#符号', 'leaf-a', 8, true);
    expect(transHits[0]?.kind).toBe('transclusion');
    expect(transHits[0]?.label).toBe('# 符号约定');

    const citeSources = [
      {
        id: 'src-1',
        kind: 'pdf' as const,
        title: 'Attention Is All You Need',
        url: null,
        blobId: null,
        contentMd: '',
        contentHtml: '<!--cure-bib:{"citekey":"vaswani2017attention","bibType":"inproceedings","title":"Attention Is All You Need","authorText":"Vaswani, Ashish; Shazeer, Noam","year":"2017","containerTitle":"NeurIPS"}-->',
        excerpt: '',
        pageCount: 15,
        author: 'Vaswani, Ashish',
        siteName: 'NeurIPS',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        deletedAtHlc: null
      },
      {
        id: 'src-2',
        kind: 'pdf' as const,
        title: 'Deep Residual Learning for Image Recognition',
        url: null,
        blobId: null,
        contentMd: '',
        contentHtml: '<!--cure-bib:{"citekey":"he2016resnet","bibType":"inproceedings","title":"Deep Residual Learning for Image Recognition","authorText":"He, Kaiming","year":"2016","containerTitle":"CVPR"}-->',
        excerpt: '',
        pageCount: 12,
        author: 'He, Kaiming',
        siteName: 'CVPR',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        deletedAtHlc: null
      }
    ];
    const citeHits = buildCitationSuggestions(citeSources, 'vaswani');
    expect(citeHits[0]?.badge).toBe('@vaswani2017attention');
    expect(citeHits[0]?.label).toBe('Attention Is All You Need');

    // Simulate apply() replacement across Chinese bracketed, bare, and multi-cite cluster inputs
    const simulateApply = (before: string, after: string, query: string): string => {
      const full = before + after;
      const cursor = before.length;
      const trigger = detectAutocompleteTrigger(before)!;
      const hit = buildCitationSuggestions(citeSources, query)[0]!;
      let out = full;
      const fakeEditor = {
        state: {
          selection: {
            from: cursor,
            $from: {
              parentOffset: cursor,
              parent: {
                content: { size: full.length },
                textBetween: (a: number, b: number) => full.slice(a, b)
              }
            }
          }
        },
        chain: () => ({
          focus: () => ({
            insertContentAt: ({ from, to }: { from: number; to: number }, rep: string) => ({
              run: () => {
                out = full.slice(0, from) + rep + full.slice(to);
                return true;
              }
            })
          })
        })
      };
      hit.apply(fakeEditor as never, trigger);
      return out;
    };
    expect(simulateApply('如文献[@vaswani', '', 'vaswani')).toBe('如文献[@vaswani2017attention]');
    expect(simulateApply('如文献[@vaswani', ']', 'vaswani')).toBe('如文献[@vaswani2017attention]');
    expect(simulateApply('如文献@vaswani', '', 'vaswani')).toBe('如文献[@vaswani2017attention]');
    expect(simulateApply('[@vaswani2017attention; @he', ']', 'he')).toBe(
      '[@vaswani2017attention; @he2016resnet]'
    );
  });
});
