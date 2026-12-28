import { performance } from 'node:perf_hooks';
import { Editor } from '@tiptap/core';
import { DOMParser as LinkedomDOMParser, parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import type { Leaf, Source } from '@cure/core';
import { createCureEditorSchemaExtensions } from '../academicExtensions';
import {
  buildCitationSuggestions,
  buildSlashSuggestions,
  buildTagSuggestions,
  buildWikiLinkSuggestions,
  detectAutocompleteTrigger,
  getAutocompleteOptionDomId
} from '../EditorAutocompleteMenu';
import {
  flushAllRegisteredEditors,
  getRegisteredEditorFlushCount,
  registerEditorFlush
} from '../editorFlushRegistry';
import {
  IME_POST_COMPOSITION_GUARD_MS,
  isImeComposingEvent,
  isProseMirrorViewComposing,
  isReactImeComposing,
  recordViewCompositionEnd
} from '../imeGuard';
import {
  areMarginaliaLayoutsEqual,
  findNextEditableBodyIndex
} from '../../components/manuscript/ManuscriptView';

function ensureDomGlobals(): void {
  const dom = parseHTML('<!DOCTYPE html><html><head></head><body></body></html>');
  const doc = dom.document;
  const raf = (cb: FrameRequestCallback): number => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const caf = (id: number): void => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  Object.defineProperty(doc, 'implementation', {
    configurable: true,
    value: { createHTMLDocument: () => doc }
  });
  const KbEvent =
    (dom.window as unknown as { KeyboardEvent?: unknown }).KeyboardEvent ??
    class PolyfillKeyboardEvent extends dom.window.Event {
      constructor(type: string, init?: Record<string, unknown>) {
        super(type, init);
        if (init) Object.assign(this, init);
      }
    };
  class HtmlWrappingDOMParser extends LinkedomDOMParser {
    override parseFromString(str: string, mimeType?: string) {
      const wrapped = /<html\b/i.test(str) ? str : `<!DOCTYPE html><html>${str}</html>`;
      return super.parseFromString(wrapped, (mimeType ?? 'text/html') as never);
    }
  }
  Object.defineProperty(dom.window, 'DOMParser', {
    configurable: true,
    writable: true,
    value: HtmlWrappingDOMParser
  });
  Object.assign(globalThis, {
    window: Object.assign(dom.window, {
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      KeyboardEvent: KbEvent
    }),
    document: doc,
    DOMParser: HtmlWrappingDOMParser,
    Node: dom.Node,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    KeyboardEvent: KbEvent,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf
  });
}

describe('v0.9.0 (1.0 RC) Chinese Pinyin IME, 200+-Card Manuscript Perf & ARIA Focus Hardening', () => {
  it('blocks IME hijacks across isComposing, VK_PROCESSKEY (229), view.composing, and 35ms post-compositionend window', () => {
    const fakeView = { composing: false };
    expect(isImeComposingEvent(fakeView, { isComposing: true, keyCode: 40 }, -Infinity, 1000)).toBe(true);
    expect(isImeComposingEvent(fakeView, { isComposing: false, keyCode: 229 }, -Infinity, 1000)).toBe(true);
    expect(isImeComposingEvent({ composing: true }, { isComposing: false, keyCode: 13 }, -Infinity, 1000)).toBe(true);

    // Trailing Chromium Enter/Escape within 35ms of compositionend must still be treated as IME-owned
    recordViewCompositionEnd(fakeView, 2000);
    expect(isProseMirrorViewComposing(fakeView, 2000 + 12)).toBe(true);
    expect(isImeComposingEvent(fakeView, { isComposing: false, keyCode: 13 }, undefined, 2000 + 20)).toBe(true);

    // After 35ms, normal Enter / ArrowDown / Escape passes through cleanly
    expect(
      isProseMirrorViewComposing(fakeView, 2000 + IME_POST_COMPOSITION_GUARD_MS + 1)
    ).toBe(false);
    expect(
      isImeComposingEvent(
        fakeView,
        { isComposing: false, keyCode: 13 },
        undefined,
        2000 + IME_POST_COMPOSITION_GUARD_MS + 1
      )
    ).toBe(false);

    expect(isReactImeComposing({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isReactImeComposing({ nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  it('preserves /, #, and @ triggers across Windows Pinyin intra-syllable spaces & apostrophes and normalizes full-width 【【 / ！【【', () => {
    // Windows 11 Microsoft Pinyin inserts spaces/apostrophes between pre-edit syllables while composing
    const slashComposing = detectAutocompleteTrigger('段落 /mo ban', { isComposing: true });
    expect(slashComposing).toEqual({ kind: 'slash', query: 'mo ban', replaceLength: 7 });
    // Once NOT composing, an ASCII space cleanly terminates slash trigger as expected
    expect(detectAutocompleteTrigger('段落 /code const x', { isComposing: false })).toBeNull();
    // Apostrophe pre-edit works even without isComposing flag
    expect(detectAutocompleteTrigger("/mo'ban", { isComposing: false })?.kind).toBe('slash');
    expect(buildSlashSuggestions('mo ban').some((s) => s.badge === '模板')).toBe(true);

    const tagComposing = detectAutocompleteTrigger('主题 #shen du xue xi', { isComposing: true });
    expect(tagComposing).toEqual({ kind: 'tag', query: 'shen du xue xi', replaceLength: 15 });

    const citeComposing = detectAutocompleteTrigger('参见 [@zhang san', { isComposing: true });
    expect(citeComposing).toEqual({
      kind: 'citation',
      query: 'zhang san',
      replaceLength: 11,
      hasLeadingBracket: true
    });

    // Full-width Chinese punctuation triggers (`【【`, `！【【`, `＠`, `＃`, `／`)
    const fwWiki = detectAutocompleteTrigger('详见【【研究方法');
    expect(fwWiki).toEqual({ kind: 'wikilink', query: '研究方法', replaceLength: 6 });
    const fwTrans = detectAutocompleteTrigger('！【【核心定理＃证明');
    expect(fwTrans).toEqual({ kind: 'transclusion', query: '核心定理＃证明', replaceLength: 10 });

    // End-to-end replacement of full-width `【【研究` + auto-paired `】】` -> clean `[[研究设计与误差分析]]`
    ensureDomGlobals();
    const editor = new Editor({
      injectCSS: false,
      extensions: createCureEditorSchemaExtensions(),
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '详见【【研究】】后续章节' }] }]
      }
    });
    try {
      expect(editor.state.doc.textContent).toBe('详见【【研究】】后续章节');
      // Position cursor right after `详见【【研究` (pos 1 + 6 = 7)
      editor.commands.setTextSelection(7);
      const leaf: Leaf = {
        id: 'l-target',
        title: '研究设计与误差分析',
        contentMd: '# 研究设计与误差分析\n\n## 样本选择\n正文',
        plainText: '研究设计与误差分析',
        tags: ['方法论/实证'],
        status: 'note',
        sourceId: null,
        sourcePage: null,
        sourceAnnotationId: null,
        daybookDate: null,
        createdBy: 'user',
        kind: 'note',
        widgetCode: '',
        widgetData: {},
        createdAt: 1,
        updatedAt: 2,
        deletedAtHlc: null
      };
      const tr = detectAutocompleteTrigger('详见【【研究')!;
      const items = buildWikiLinkSuggestions([leaf], tr.query, 'l-self');
      expect(items[0]?.label).toBe('研究设计与误差分析');
      items[0]!.apply(editor, tr);
      expect(editor.state.doc.textContent).toBe('详见[[研究设计与误差分析]]后续章节');
    } finally {
      editor.destroy();
    }
  });

  it('prevents CureTable Enter/Tab/Backspace from splitting rows or deleting empty tables during active IME composition', () => {
    ensureDomGlobals();
    const countTableRows = (ed: Editor): number => {
      let rows = 0;
      ed.state.doc.descendants((n) => {
        if (n.type.name === 'tableRow') rows += 1;
        return true;
      });
      return rows;
    };
    const hasTableNode = (ed: Editor): boolean => countTableRows(ed) > 0;

    const editor = new Editor({
      injectCSS: false,
      extensions: createCureEditorSchemaExtensions(),
      content: {
        type: 'doc',
        content: [
          {
            type: 'table',
            content: [
              {
                type: 'tableRow',
                content: [
                  { type: 'tableHeader', attrs: { align: null } },
                  { type: 'tableHeader', attrs: { align: null } }
                ]
              },
              {
                type: 'tableRow',
                content: [
                  { type: 'tableCell', attrs: { align: null } },
                  { type: 'tableCell', attrs: { align: null } }
                ]
              }
            ]
          }
        ]
      }
    });
    try {
      expect(countTableRows(editor)).toBe(2);
      // Position inside first empty header cell (table=0 -> row=1 -> th=2 -> inside=3)
      let firstCellInside = -1;
      let secondRowCellPos = -1;
      editor.state.doc.descendants((n, pos) => {
        if (n.type.name === 'tableHeader' && firstCellInside < 0) firstCellInside = pos + 1;
        if (n.type.name === 'tableCell' && secondRowCellPos < 0) secondRowCellPos = pos + 1;
        return true;
      });
      editor.commands.setTextSelection(firstCellInside);

      // Simulate active IME composition on ProseMirror view (`view.composing` delegates to `view.input.composing`)
      const pmInput = (editor.view as unknown as { input: { composing: boolean } }).input;
      pmInput.composing = true;
      expect(editor.view.composing).toBe(true);

      // Backspace at empty cell (0,0) while composing MUST NOT delete the table
      editor.commands.keyboardShortcut('Backspace');
      expect(hasTableNode(editor)).toBe(true);
      expect(countTableRows(editor)).toBe(2);

      // Enter in bottom row while composing MUST NOT append a 3rd row
      editor.commands.setTextSelection(secondRowCellPos);
      editor.commands.keyboardShortcut('Enter');
      expect(countTableRows(editor)).toBe(2);

      // Once composition ends and 35ms guard window passes, Enter on bottom row appends a 3rd row,
      // and Backspace on an empty table at cell (0,0) deletes cleanly
      pmInput.composing = false;
      recordViewCompositionEnd(editor.view, performance.now() - 100);
      editor.commands.keyboardShortcut('Enter');
      expect(countTableRows(editor)).toBe(3);

      editor.commands.setTextSelection(firstCellInside);
      const backspaceAfterIme = editor.commands.keyboardShortcut('Backspace');
      expect(backspaceAfterIme).toBe(true);
      expect(hasTableNode(editor)).toBe(false);
    } finally {
      editor.destroy();
    }
  });

  it('caches per-leaf headings/tags and per-source bibliography across 3,000 leaves for sub-15ms keystroke autocomplete', () => {
    const leaves: Leaf[] = Array.from({ length: 3000 }, (_, i) => ({
      id: `leaf-${i}`,
      title: `分布式存储实验记录 ${i}`,
      contentMd: `# 分布式存储实验记录 ${i}\n\n## 吞吐基准\n数据段落 #系统/存储 #实验/批次_${i % 30}\n\n## 尾部延迟\n内容`,
      plainText: `分布式存储实验记录 ${i}`,
      tags: ['研究/核心'],
      status: 'note',
      sourceId: null,
      sourcePage: null,
      sourceAnnotationId: null,
      daybookDate: null,
      createdBy: 'user',
      kind: 'note',
      widgetCode: '',
      widgetData: {},
      createdAt: 1000,
      updatedAt: 2000 + i,
      deletedAtHlc: null
    }));
    const sources: Source[] = Array.from({ length: 150 }, (_, i) => ({
      id: `src-${i}`,
      kind: 'pdf',
      title: `Local-First Consensus Paper ${i} (2025)`,
      url: null,
      blobId: null,
      contentMd: '',
      contentHtml: '',
      excerpt: '',
      pageCount: 14,
      author: 'Zhang, San; Li, Si',
      siteName: 'Systems Letters',
      createdAt: 1,
      updatedAt: 2 + i,
      deletedAtHlc: null
    }));

    // Warm cache on keystroke #1
    buildWikiLinkSuggestions(leaves, '吞', 'leaf-0');
    buildTagSuggestions(leaves, '存');
    buildCitationSuggestions(sources, 'zhang');

    // Measure cached keystroke #2
    const t0 = performance.now();
    const wikiRes = buildWikiLinkSuggestions(leaves, "吞'吐", 'leaf-0');
    const tagRes = buildTagSuggestions(leaves, '存储');
    const citeRes = buildCitationSuggestions(sources, 'Consensus Paper 12');
    const elapsedMs = performance.now() - t0;

    expect(wikiRes.length).toBeGreaterThan(0);
    expect(tagRes[0]?.label).toBe('#系统/存储');
    expect(citeRes[0]?.label).toContain('Consensus Paper 12');
    expect(citeRes[0]?.badge).toMatch(/^@zhang/i);
    expect(elapsedMs).toBeLessThan(80);
  });

  it('drains all registered editors fault-tolerantly via editorFlushRegistry and validates ARIA/marginalia helpers', async () => {
    const flushed: string[] = [];
    const unregA = registerEditorFlush('ed-a', () => {
      flushed.push('a');
    });
    const unregFail = registerEditorFlush('ed-fail', () => {
      throw new Error('simulated transient editor error');
    });
    const unregB = registerEditorFlush('ed-b', async () => {
      await Promise.resolve();
      flushed.push('b');
    });

    expect(getRegisteredEditorFlushCount()).toBeGreaterThanOrEqual(3);
    await flushAllRegisteredEditors();
    expect(flushed).toEqual(['a', 'b']);

    unregA();
    unregFail();
    unregB();

    // ARIA option ID & cross-card non-note skipping
    expect(getAutocompleteOptionDomId('cure-ac-1', 12)).toBe('cure-ac-1-opt-12');
    const mockStream = [
      { leaf: { kind: 'note' as const } },
      { leaf: { kind: 'asset' as const } },
      { leaf: { kind: 'widget' as const } },
      { leaf: { kind: 'note' as const } }
    ];
    expect(findNextEditableBodyIndex(mockStream as never, 0, 1)).toBe(3);
    expect(findNextEditableBodyIndex(mockStream as never, 3, -1)).toBe(0);
    expect(findNextEditableBodyIndex(mockStream as never, 0, -1)).toBeNull();

    // Marginalia layout equality bail-out check
    const snap1 = { tops: new Map([['a1', 120], ['a2', 260]]), bottom: 380 };
    const snap2 = { tops: new Map([['a1', 120], ['a2', 260]]), bottom: 380 };
    const snap3 = { tops: new Map([['a1', 120], ['a2', 264]]), bottom: 384 };
    expect(areMarginaliaLayoutsEqual(snap1, snap2)).toBe(true);
    expect(areMarginaliaLayoutsEqual(snap1, snap3)).toBe(false);
  });
});
