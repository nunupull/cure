import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  buildMarkdownYjsUpdate,
  compactYjsUpdates,
  reconcileYjsUpdatesToMarkdown
} from '../yjsReconcile';

describe('reconcileYjsUpdatesToMarkdown (multi-device CRDT convergence & v0.6.0 lossless academic schema)', () => {
  it('merges concurrent edits to different paragraphs from two devices without LWW loss', () => {
    const base = new Y.Doc();
    const baseFrag = base.getXmlFragment('content');
    const h = new Y.XmlElement('heading');
    h.setAttribute('level', 2 as unknown as string);
    h.insert(0, [new Y.XmlText('协同文档标题')]);
    const p1 = new Y.XmlElement('paragraph');
    p1.insert(0, [new Y.XmlText('第一段原始文本。')]);
    const p2 = new Y.XmlElement('paragraph');
    p2.insert(0, [new Y.XmlText('第二段原始文本。')]);
    baseFrag.insert(0, [h, p1, p2]);
    const seedUpdate = Y.encodeStateAsUpdate(base);

    const devA = new Y.Doc();
    const devB = new Y.Doc();
    Y.applyUpdate(devA, seedUpdate);
    Y.applyUpdate(devB, seedUpdate);

    const aP1 = devA.getXmlFragment('content').get(1) as Y.XmlElement;
    (aP1.get(0) as Y.XmlText).insert(8, ' [来自设备A的补充]');
    const updateA = Y.encodeStateAsUpdate(devA);

    const bP2 = devB.getXmlFragment('content').get(2) as Y.XmlElement;
    (bP2.get(0) as Y.XmlText).insert(8, ' [来自设备B的补充]');
    const updateB = Y.encodeStateAsUpdate(devB);

    const merged = reconcileYjsUpdatesToMarkdown([seedUpdate, updateA, updateB]);
    expect(merged).not.toBeNull();
    expect(merged!.title).toBe('协同文档标题');
    expect(merged!.contentMd).toContain('## 协同文档标题');
    expect(merged!.contentMd).toContain('第一段原始文本。 [来自设备A的补充]');
    expect(merged!.contentMd).toContain('第二段原始文本。 [来自设备B的补充]');
    expect(merged!.plainText).toContain('来自设备A的补充');
    expect(merged!.plainText).toContain('来自设备B的补充');

    base.destroy();
    devA.destroy();
    devB.destroy();
  });

  it('ignores malformed updates and returns null for empty fragment', () => {
    expect(reconcileYjsUpdatesToMarkdown([])).toBeNull();
    expect(reconcileYjsUpdatesToMarkdown([new Uint8Array([0xff, 0x00, 0xaa])])).toBeNull();
  });

  it('builds an incremental Yjs update from mobile Markdown that applies live onto an open Desktop Y.Doc', () => {
    const desktopDoc = new Y.Doc();
    const frag = desktopDoc.getXmlFragment('content');
    const h = new Y.XmlElement('heading');
    h.setAttribute('level', 2 as unknown as string);
    h.insert(0, [new Y.XmlText('旧标题')]);
    frag.insert(0, [h]);
    const initial = Y.encodeStateAsUpdate(desktopDoc);

    const mobileMd = [
      '## 手机修订后的标题',
      '',
      '> 手机端引用段落',
      '',
      '- [x] 已完成待办',
      '- [ ] 待跟进 ==重点高亮== 与 **加粗** 和 [[关联卡片]]'
    ].join('\n');

    const delta = buildMarkdownYjsUpdate([initial], mobileMd);
    expect(delta.byteLength).toBeGreaterThan(0);

    Y.applyUpdate(desktopDoc, delta, 'remote-sync');
    const finalMerged = reconcileYjsUpdatesToMarkdown([Y.encodeStateAsUpdate(desktopDoc)]);
    expect(finalMerged).not.toBeNull();
    expect(finalMerged!.title).toBe('手机修订后的标题');
    expect(finalMerged!.contentMd).toContain('## 手机修订后的标题');
    expect(finalMerged!.contentMd).toContain('> 手机端引用段落');
    expect(finalMerged!.contentMd).toContain('- [x] 已完成待办');
    expect(finalMerged!.contentMd).toContain('==重点高亮==');
    expect(finalMerged!.contentMd).toContain('**加粗**');
    expect(finalMerged!.contentMd).toContain('[[关联卡片]]');

    desktopDoc.destroy();
  });

  it('round-trips GFM tables, cure-blob:// images, inline/block LaTeX math, callouts, transclusions, and [@citekey] losslessly', () => {
    const sha256 = 'a'.repeat(64);
    const blobUrl = `cure-blob://vault/${sha256}?type=image%2Fpng&filename=fig-1.png`;
    const academicMd = [
      '## 定量实验与收敛性证明',
      '',
      `注意力机制在长序列上具有 $O(n^2)$ 复杂度 [@vaswani2017attention, p. 4; @kleppmann2017ddia]，预算上限为 $100 USD，详见 [[关联定理#引理一|引理一]]。`,
      '',
      `![系统架构图](${blobUrl} "图 1 架构总览")`,
      '',
      '$$',
      '\\mathcal{L}(\\theta) = \\sum_{i=1}^{N} \\| f_\\theta(x_i) - y_i \\|_2^2',
      '$$',
      '',
      '> [!IMPORTANT] 收敛上界定理',
      '> 当步长满足 $\\eta < 2 / L$ 时，梯度下降严格单调收敛。',
      '',
      '| 模型方案 | 渐近复杂度 | 管道示例 |',
      '| :--- | :---: | ---: |',
      '| **基线方法** | $O(n^2)$ | `cat a \\| grep b` |',
      '| *稀疏近似* | $O(n \\log n)$ | ==3.2 ms== |',
      '',
      '![[公共定义#符号约定]]'
    ].join('\n');

    const firstUpdate = buildMarkdownYjsUpdate([], academicMd);
    expect(firstUpdate.byteLength).toBeGreaterThan(0);

    // Inspect underlying ProseMirror Y.Doc structure to prove 1:1 TipTap node & attr parity
    const doc = new Y.Doc();
    Y.applyUpdate(doc, firstUpdate);
    const topNodes = doc.getXmlFragment('content').toArray() as Y.XmlElement[];
    const nodeNames = topNodes.map((n) => n.nodeName);
    expect(nodeNames).toContain('heading');
    expect(nodeNames).toContain('paragraph');
    expect(nodeNames).toContain('blockMath');
    expect(nodeNames).toContain('callout');
    expect(nodeNames).toContain('table');
    expect(nodeNames).toContain('transclusion');

    // Reconcile back to Markdown and verify zero data loss across all academic constructs
    const reconciled = reconcileYjsUpdatesToMarkdown([firstUpdate]);
    expect(reconciled).not.toBeNull();
    const outMd = reconciled!.contentMd;
    expect(reconciled!.title).toBe('定量实验与收敛性证明');
    expect(outMd).toContain('$O(n^2)$');
    expect(outMd).toContain('[@vaswani2017attention, p. 4; @kleppmann2017ddia]');
    expect(outMd).toContain('$100 USD');
    expect(outMd).toContain('[[关联定理#引理一|引理一]]');
    expect(outMd).toContain(`![系统架构图](${blobUrl} "图 1 架构总览")`);
    expect(outMd).toContain('\\mathcal{L}(\\theta) = \\sum_{i=1}^{N} \\| f_\\theta(x_i) - y_i \\|_2^2');
    expect(outMd).toContain('> [!IMPORTANT] 收敛上界定理');
    expect(outMd).toContain('> 当步长满足 $\\eta < 2 / L$ 时，梯度下降严格单调收敛。');
    expect(outMd).toContain('| :--');
    expect(outMd).toContain(':---:');
    expect(outMd).toContain('---: |');
    expect(outMd).toContain('**基线方法**');
    expect(outMd).toContain('`cat a \\| grep b`');
    expect(outMd).toContain('==3.2 ms==');
    expect(outMd).toContain('![[公共定义#符号约定]]');

    // Verify snapshot compaction + incremental tail update reconciliation
    const secondMd = `${outMd}\n\n补充结论段落 $x_0 = 1$。`;
    const tailDelta = buildMarkdownYjsUpdate([], secondMd, { snapshot: firstUpdate });
    const withSnapshot = reconcileYjsUpdatesToMarkdown([tailDelta], firstUpdate);
    expect(withSnapshot?.contentMd).toContain('补充结论段落 $x_0 = 1$。');
    expect(withSnapshot?.contentMd).toContain('![[公共定义#符号约定]]');

    const compacted = compactYjsUpdates(firstUpdate, [tailDelta]);
    expect(compacted).not.toBeNull();
    const fromCompacted = reconcileYjsUpdatesToMarkdown([], compacted);
    expect(fromCompacted?.contentMd).toBe(withSnapshot?.contentMd);

    doc.destroy();
  });
});
