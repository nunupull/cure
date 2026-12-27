import { describe, expect, it } from 'vitest';
import {
  buildBacklinksIndex,
  buildTagHierarchy,
  extractInlineTags,
  findUnlinkedMentions,
  flattenTagHierarchy,
  getMergedLeafTags,
  getTagAncestors,
  isEligibleMentionTitle,
  linkUnlinkedMentionInMarkdown,
  matchesTagFilter,
  type Leaf
} from '../index';

function makeTestLeaf(
  id: string,
  title: string,
  contentMd: string,
  opts: Partial<Leaf> = {}
): Leaf {
  return {
    id,
    title,
    plainText: opts.plainText ?? contentMd,
    contentMd,
    tags: opts.tags ?? [],
    status: opts.status ?? 'note',
    sourceId: null,
    sourcePage: null,
    sourceAnnotationId: null,
    daybookDate: null,
    createdBy: 'user',
    kind: opts.kind ?? 'note',
    widgetCode: '',
    widgetData: opts.widgetData ?? {},
    createdAt: opts.createdAt ?? 1000,
    updatedAt: opts.updatedAt ?? 1000,
    deletedAtHlc: opts.deletedAtHlc ?? null
  };
}

describe('Hierarchical Tags (#课题/子标签)', () => {
  it('extracts #tag and #parent/child from prose, headings, and card titles while ignoring ATX # markers, hex colors, URLs, and code blocks', () => {
    const md = [
      '# 一级标题本身不是标签',
      '## 阶段复盘 #课题/田野调查/样本A',
      '正文中包含 #方法论 与 #课题/定量分析，忽略 #fff、#ff00aa、#1a2b3c4d、#2026、https://example.org/docs#课题/锚点。',
      '忽略行内代码 `#课题/代码内` 以及代码块：',
      '```css',
      '.box { color: #ff6600; /* #课题/注释伪标签 */ }',
      '```',
      '~~~md',
      '#代码块内伪标签',
      '~~~'
    ].join('\n');

    expect(extractInlineTags(md)).toEqual([
      '课题/田野调查/样本A',
      '方法论',
      '课题/定量分析'
    ]);

    const leaf = makeTestLeaf('l1', '访谈提纲 #课题/定性访谈', md, {
      tags: ['#文献//精读/']
    });
    const merged = getMergedLeafTags(leaf);
    expect(merged).toEqual([
      '文献/精读',
      '课题/定性访谈',
      '课题/田野调查/样本A',
      '方法论',
      '课题/定量分析'
    ]);
  });

  it('matches prefix #父标签 without sibling prefix bleed and builds deduplicated tag trees', () => {
    expect(getTagAncestors('#课题/田野调查/样本A')).toEqual([
      '课题',
      '课题/田野调查',
      '课题/田野调查/样本A'
    ]);

    const card1Tags = ['课题/田野调查/样本A', '课题/定量分析'];
    const card2Tags = ['课题/田野调查/样本B'];
    const card3Tags = ['课题组/周会'];

    expect(matchesTagFilter(card1Tags, '#课题')).toBe(true);
    expect(matchesTagFilter(card1Tags, '课题/田野调查')).toBe(true);
    // Must NEVER false-match "课题组" when filtering by "#课题"
    expect(matchesTagFilter(card3Tags, '#课题')).toBe(false);

    const tree = buildTagHierarchy([card1Tags, card2Tags, card3Tags]);
    expect(tree.map((n) => [n.tag, n.exactCount, n.totalCount])).toEqual([
      ['课题', 0, 2],
      ['课题组', 0, 1]
    ]);
    const flat = flattenTagHierarchy(tree);
    expect(flat.map((n) => `${'  '.repeat(n.depth)}${n.tag}:${n.totalCount}`)).toEqual([
      '课题:2',
      '  课题/田野调查:2',
      '    课题/田野调查/样本A:1',
      '    课题/田野调查/样本B:1',
      '  课题/定量分析:1',
      '课题组:1',
      '  课题组/周会:1'
    ]);
  });
});

describe('Unlinked Mentions (潜在提及 -> 关联双链)', () => {
  it('enforces >= 2 CJK or >= 4 Latin title eligibility and rejects generic placeholder titles', () => {
    expect(isEligibleMentionTitle('')).toBe(false);
    expect(isEligibleMentionTitle('未命名卡片')).toBe(false);
    expect(isEligibleMentionTitle('新卡片')).toBe(false);
    expect(isEligibleMentionTitle('水')).toBe(false);
    expect(isEligibleMentionTitle('API')).toBe(false);
    expect(isEligibleMentionTitle('空间')).toBe(true);
    expect(isEligibleMentionTitle('AI写作')).toBe(true);
    expect(isEligibleMentionTitle('SQLite')).toBe(true);
  });

  it('finds case-insensitive unlinked mentions outside [[links]], code blocks, Markdown links, and partial English words, then converts cleanly to [[卡片标题]]', () => {
    const targetCjk = makeTestLeaf('t-cjk', '空间索引', '## 空间索引\n\n基于 R-Tree 的二维检索。');
    const targetLatin = makeTestLeaf('t-lat', 'Flow', '## Flow\n\n二维到一维投影引擎。');

    const alreadyLinkedOnly = makeTestLeaf(
      's-linked',
      '已关联卡片',
      '这里已经写了 [[空间索引]] 和 [[空间索引|别名]]，代码里有 `空间索引`，代码块里：\n```\n空间索引\n```',
      { updatedAt: 400 }
    );
    const unlinkedCjkSource = makeTestLeaf(
      's-unlinked-cjk',
      '渲染优化记录',
      '首段先参考 [[空间索引]]，但第二段再次提到 空间索引 在万卡白板中的视口裁剪收益。',
      { updatedAt: 500 }
    );
    const partialLatinTrap = makeTestLeaf(
      's-trap',
      '英文词界陷阱',
      'The workflow and overflow modules visit [Flow Doc](https://example.com/Flow) and `flow`.',
      { updatedAt: 600 }
    );
    const validLatinMention = makeTestLeaf(
      's-latin-ok',
      '投影管线笔记',
      '在双栏模式下，flow 引擎保证大纲顺序稳定。',
      { updatedAt: 700 }
    );

    const allLeaves = [
      targetCjk,
      targetLatin,
      alreadyLinkedOnly,
      unlinkedCjkSource,
      partialLatinTrap,
      validLatinMention
    ];

    // 1. CJK mentions: ignores alreadyLinkedOnly, catches the second unlinked occurrence in unlinkedCjkSource
    const cjkMentions = findUnlinkedMentions(targetCjk, allLeaves);
    expect(cjkMentions).toHaveLength(1);
    expect(cjkMentions[0]?.sourceLeafId).toBe('s-unlinked-cjk');
    expect(cjkMentions[0]?.snippet).toContain('空间索引');

    // Convert unlinked mention to [[空间索引]] without double-wrapping the existing [[空间索引]]!
    const linkedCjk = linkUnlinkedMentionInMarkdown(
      unlinkedCjkSource.contentMd,
      targetCjk.title
    );
    expect(linkedCjk.replacedCount).toBe(1);
    expect(linkedCjk.contentMd).toBe(
      '首段先参考 [[空间索引]]，但第二段再次提到 [[空间索引]] 在万卡白板中的视口裁剪收益。'
    );
    // After linking, 0 unlinked mentions remain and backlinks index includes s-unlinked-cjk!
    const updatedSource = { ...unlinkedCjkSource, contentMd: linkedCjk.contentMd };
    expect(findUnlinkedMentions(targetCjk, [targetCjk, updatedSource])).toHaveLength(0);
    const graphAfter = buildBacklinksIndex([targetCjk, updatedSource]);
    expect(graphAfter.incoming.get(targetCjk.id)?.map((b) => b.sourceLeafId)).toContain(
      's-unlinked-cjk'
    );

    // 2. Latin case-insensitive + ASCII word-boundary protection: skips "workflow"/"overflow"/URL/code, matches standalone "flow"
    const latinMentions = findUnlinkedMentions(targetLatin, allLeaves);
    expect(latinMentions.map((m) => m.sourceLeafId)).toEqual(['s-latin-ok']);
    expect(latinMentions[0]?.matchedText).toBe('flow');

    const linkedLatin = linkUnlinkedMentionInMarkdown(
      validLatinMention.contentMd,
      targetLatin.title
    );
    expect(linkedLatin.contentMd).toBe('在双栏模式下，[[Flow]] 引擎保证大纲顺序稳定。');
  });
});
