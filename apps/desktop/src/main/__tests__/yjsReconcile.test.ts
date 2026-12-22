import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { buildMarkdownYjsUpdate, reconcileYjsUpdatesToMarkdown } from '../yjsReconcile';

describe('reconcileYjsUpdatesToMarkdown (multi-device CRDT convergence)', () => {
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

    // Device A appends to Paragraph 1
    const aP1 = devA.getXmlFragment('content').get(1) as Y.XmlElement;
    (aP1.get(0) as Y.XmlText).insert(8, ' [来自设备A的补充]');
    const updateA = Y.encodeStateAsUpdate(devA);

    // Device B concurrently appends to Paragraph 2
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

    // Apply live onto open desktop Y.Doc without recreating it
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
});
