import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/core';
import { DOMParser as PMDOMParser, type Node as PMNode } from '@tiptap/pm/model';
import { parseHTML } from 'linkedom';
import { createCureEditorSchemaExtensions } from '../academicExtensions';
import { buildSlashSuggestions } from '../EditorAutocompleteMenu';
import { htmlToMarkdown, markdownToHtml } from '../markdownCodec';
import {
  resolveSafeProseMirrorSplitPos,
  runCausalYjsCardSplit,
  snapSplitOffsetOutsideInlineTokens,
  splitProseMirrorDocAtPos
} from '../splitAtCursor';
import * as Y from 'yjs';
import { createAcademicYjsCodec } from '@cure/core';
import {
  computeOutlineDropTargetIndex,
  resolveOutlineHoverPosition
} from '../../components/manuscript/ManuscriptOutlineRail';

function parseMarkdownToPmDoc(markdown: string): { doc: PMNode; domDoc: Document } {
  const schema = getSchema(createCureEditorSchemaExtensions({ currentLeafId: 'leaf-split-test' }));
  const html = markdownToHtml(markdown);
  const { document: domDoc } = parseHTML(`<!DOCTYPE html><html><body><div id="root">${html}</div></body></html>`);
  const root = domDoc.getElementById('root')!;
  const doc = PMDOMParser.fromSchema(schema).parse(root);
  return { doc, domDoc: domDoc as unknown as Document };
}

function findPosInText(doc: PMNode, needle: string, offsetInsideNeedle = 0): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text) {
      const idx = node.text.indexOf(needle);
      if (idx !== -1) {
        found = pos + idx + offsetInsideNeedle;
        return false;
      }
    }
    return true;
  });
  if (found === -1) throw new Error(`Needle "${needle}" not found in ProseMirror doc`);
  return found;
}

describe('v0.7.0 lossless ProseMirror AST card split, slash templates & outline drag math', () => {
  it('splits ProseMirror AST cleanly between blocks and inside paragraphs without corrupting math or cure-blob:// images', () => {
    const sha256 = 'b'.repeat(64);
    const blobUrl = `cure-blob://vault/${sha256}?type=image%2Fpng&filename=curve.png`;
    const md = [
      '## 第一部分推导',
      '',
      `前文包含行内公式 $E = mc^2$ 与架构配图 ![误差曲线](${blobUrl})，在此处拆分。后半段包含收敛率 $\\mathcal{O}(1/k)$ 与补充说明。`,
      '',
      '$$',
      '\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}',
      '$$'
    ].join('\n');

    const { doc, domDoc } = parseMarkdownToPmDoc(md);
    const splitCursor = findPosInText(doc, '后半段包含收敛率', 0);

    const res = splitProseMirrorDocAtPos(doc, splitCursor, domDoc);
    expect(res).not.toBeNull();
    expect(res!.beforeMd).toContain('## 第一部分推导');
    expect(res!.beforeMd).toContain('$E = mc^2$');
    expect(res!.beforeMd).toContain(`![误差曲线](${blobUrl})`);
    expect(res!.beforeMd).not.toContain('后半段包含收敛率');

    expect(res!.afterMd).toContain('后半段包含收敛率 $\\mathcal{O}(1/k)$ 与补充说明。');
    expect(res!.afterMd).toContain('\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}');
    expect(res!.afterMd).not.toContain(blobUrl);
  });

  it('never bisects [[wikilink]], ![[transclusion]], [@citekey], or [link](url) when cursor sits mid-token', () => {
    expect(
      snapSplitOffsetOutsideInlineTokens('参见 [[定量研究#稳健性检验|稳健性]] 的结论', 9)
    ).toBe(3);
    expect(
      snapSplitOffsetOutsideInlineTokens('参见 [[定量研究#稳健性检验|稳健性]] 的结论', 18)
    ).toBe(21);

    const md =
      '前半句结论参见 [[定量研究#稳健性检验|稳健性]] 以及文献 [@vaswani2017attention, p. 4] 的实验。';
    const { doc, domDoc } = parseMarkdownToPmDoc(md);

    // Put cursor strictly inside `[[定量研究#稳健性检验|稳健性]]`
    const midWikilinkPos = findPosInText(doc, '[[定量研究#稳健性检验|稳健性]]', 5);
    const splitWiki = splitProseMirrorDocAtPos(doc, midWikilinkPos, domDoc);
    expect(splitWiki).not.toBeNull();
    expect(splitWiki!.beforeMd).not.toContain('[[');
    expect(splitWiki!.afterMd).toContain('[[定量研究#稳健性检验|稳健性]]');
    expect(splitWiki!.afterMd).toContain('[@vaswani2017attention, p. 4]');

    // Put cursor strictly inside `[@vaswani2017attention, p. 4]`
    const midCitePos = findPosInText(doc, '[@vaswani2017attention, p. 4]', 18);
    const splitCite = splitProseMirrorDocAtPos(doc, midCitePos, domDoc);
    expect(splitCite).not.toBeNull();
    expect(splitCite!.beforeMd).toContain('[[定量研究#稳健性检验|稳健性]]');
    expect(splitCite!.beforeMd).toContain('[@vaswani2017attention, p. 4]');
    expect(splitCite!.afterMd).toBe('的实验。');
  });

  it('snaps cursor inside an indivisible GFM table to the table boundary so tables never fracture into invalid half-tables', () => {
    const md = [
      '导言说明段落。',
      '',
      '| 模型 | 准确率 |',
      '| :--- | ---: |',
      '| 基线组 | 91.2% |',
      '| 实验组 | 96.8% |',
      '',
      '表格后的讨论段落。'
    ].join('\n');

    const { doc, domDoc } = parseMarkdownToPmDoc(md);
    const midCellPos = findPosInText(doc, '91.2%', 2);
    const safePos = resolveSafeProseMirrorSplitPos(doc, midCellPos);
    expect(safePos).not.toBe(midCellPos);

    const res = splitProseMirrorDocAtPos(doc, midCellPos, domDoc);
    expect(res).not.toBeNull();
    expect(res!.beforeMd).toContain('| 模型 | 准确率 |');
    expect(res!.beforeMd).toContain('| 基线组 | 91.2% |');
    expect(res!.beforeMd).toContain('| 实验组 | 96.8% |');
    expect(res!.afterMd).toBe('表格后的讨论段落。');
  });

  it('exposes all 4 structured academic card templates on `/` slash commands backed by @cure/core STARTER_CARD_TEMPLATES', () => {
    const templateSuggestions = buildSlashSuggestions('模板');
    const labels = templateSuggestions.map((s) => s.label);
    expect(labels).toEqual(['文献精读卡', '康奈尔笔记卡', '假设与证据卡', '实验记录卡']);
    expect(templateSuggestions.every((s) => s.badge === '模板')).toBe(true);

    // Individual keyword lookup works cleanly
    expect(buildSlashSuggestions('康奈尔').map((s) => s.label)).toContain('康奈尔笔记卡');
    expect(buildSlashSuggestions('实验').map((s) => s.label)).toContain('实验记录卡');

    // Verify template insertion via mock editor round-trips through markdownCodec
    let insertedHtml = '';
    const fakeEditor = {
      state: { selection: { from: 3 } },
      chain: () => ({
        focus: () => ({
          deleteRange: () => ({ run: () => true }),
          insertContent: (html: string) => ({
            run: () => {
              insertedHtml = html;
              return true;
            }
          })
        })
      })
    };
    templateSuggestions[1]!.apply(fakeEditor as never, {
      kind: 'slash',
      query: '模板',
      replaceLength: 3
    });
    const roundtrippedMd = htmlToMarkdown(insertedHtml);
    expect(roundtrippedMd).toContain('康奈尔');
  });

  it('computes exact outline drag-and-drop target indices for forward, backward, edge, and adjacent no-op drops', () => {
    expect(resolveOutlineHoverPosition(104, 100, 28)).toBe('before');
    expect(resolveOutlineHoverPosition(122, 100, 28)).toBe('after');

    // Adjacent drops on [0, 1, 2, 3] are clean no-ops (`null`)
    expect(computeOutlineDropTargetIndex(1, 1, 'before')).toBeNull();
    expect(computeOutlineDropTargetIndex(1, 1, 'after')).toBeNull();
    expect(computeOutlineDropTargetIndex(1, 0, 'after')).toBeNull();
    expect(computeOutlineDropTargetIndex(1, 2, 'before')).toBeNull();

    // Forward moves account for removal of `fromIndex`
    expect(computeOutlineDropTargetIndex(0, 2, 'after')).toBe(2);
    expect(computeOutlineDropTargetIndex(0, 3, 'after')).toBe(3);
    expect(computeOutlineDropTargetIndex(0, 2, 'before')).toBe(1);

    // Backward moves preserve target index directly
    expect(computeOutlineDropTargetIndex(3, 0, 'before')).toBe(0);
    expect(computeOutlineDropTargetIndex(3, 1, 'before')).toBe(1);
    expect(computeOutlineDropTargetIndex(2, 0, 'after')).toBe(1);
  });

  it('flushes <360ms pre-split typing before snapshotting undo and persists causal Yjs truncation delta so restart replay never resurrects afterMd', () => {
    const codec = createAcademicYjsCodec(Y);
    const liveDoc = new Y.Doc();
    const persistedUpdates: Uint8Array[] = [];
    let storeLeafMd = '## 初始段落\n\n第一段旧内容。';

    // Seed initial binary history in SQLite / outbox
    const seedUpdate = codec.buildMarkdownYjsUpdate([], storeLeafMd);
    Y.applyUpdate(liveDoc, seedUpdate);
    persistedUpdates.push(seedUpdate);

    // User types a new second paragraph `<360ms` before pressing Ctrl+Shift+Enter (buffered, not flushed yet)
    const preSplitFullMd = '## 初始段落\n\n第一段修订后内容（含 100ms 前新输入）。\n\n## 拆出小节\n\n拆往第二张卡片的段落 $x^2 + y^2 = r^2$。';
    const bufferedTypingUpdate = codec.buildMarkdownYjsUpdate([seedUpdate], preSplitFullMd);
    Y.applyUpdate(liveDoc, bufferedTypingUpdate);
    let pendingBuffer: Uint8Array[] = [bufferedTypingUpdate];

    let undoSnapshotSeenBySplitAction = '';
    const beforeMd = '## 初始段落\n\n第一段修订后内容（含 100ms 前新输入）。';
    const afterMd = '## 拆出小节\n\n拆往第二张卡片的段落 $x^2 + y^2 = r^2$。';

    runCausalYjsCardSplit({
      doc: liveDoc,
      hasBinaryHistory: true,
      markHasBinaryHistory: () => {},
      beforeMd,
      afterMd,
      flushPendingPreSplitEdits: () => {
        if (pendingBuffer.length > 0) {
          const merged = Y.mergeUpdates(pendingBuffer);
          pendingBuffer = [];
          persistedUpdates.push(merged);
          storeLeafMd = preSplitFullMd;
        }
      },
      applyBeforeContentToDoc: () => {
        // Mutate liveDoc in place to `beforeMd` (same causal Y.Doc truncation Collaboration performs)
        const truncDelta = codec.buildMarkdownYjsUpdate(
          [Y.encodeStateAsUpdate(liveDoc)],
          beforeMd
        );
        Y.applyUpdate(liveDoc, truncDelta);
      },
      onSplitPlacement: (bMd) => {
        // Verify pre-split `<360ms` typing was flushed to store BEFORE splitPlacementAfter snapshots `prevLeafSnap`
        undoSnapshotSeenBySplitAction = storeLeafMd;
        storeLeafMd = bMd;
      },
      persistBeforeLeafAndYjs: (bMd, _plain, _title, yjsUpd) => {
        storeLeafMd = bMd;
        persistedUpdates.push(yjsUpd);
      }
    });

    // 1) Ctrl+Z undo snapshot captured the <360ms pre-split typing rather than stale text
    expect(undoSnapshotSeenBySplitAction).toBe(preSplitFullMd);
    expect(pendingBuffer).toHaveLength(0);

    // 2) Replaying ALL persisted SQLite `yjs_updates` into a brand-new Y.Doc on restart/sync yields ONLY `beforeMd` (zero ghost resurrection of `afterMd`)
    const reconciledOnRestart = codec.reconcileYjsUpdatesToMarkdown(persistedUpdates);
    expect(reconciledOnRestart).not.toBeNull();
    expect(reconciledOnRestart!.contentMd).toBe(beforeMd);
    expect(reconciledOnRestart!.contentMd).not.toContain('拆出小节');
    expect(reconciledOnRestart!.contentMd).not.toContain('拆往第二张卡片的段落');

    liveDoc.destroy();
  });
});
