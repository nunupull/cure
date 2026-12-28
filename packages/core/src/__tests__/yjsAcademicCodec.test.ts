import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createAcademicYjsCodec } from '../yjsAcademicCodec';

const codec = createAcademicYjsCodec(Y);

describe('Shared lossless Academic Yjs <-> Markdown codec (v0.6.0)', () => {
  it('round-trips academic tables, cure-blob images, inline/block LaTeX math, callouts, transclusions, wikilinks & citations 1:1', () => {
    const richMarkdown = [
      '## 异质性机制与模型设定',
      '',
      '本文基于 [[研究框架#核心假设|假设一]] 与文献 [@chen2026spatial, p. 42; @zhou2025method] 构建估计式 $\\hat{\\beta}_{it} = \\alpha_i + \\gamma_t$，并插入行内图示 ![示意](cure-blob://vault/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef "图1")。',
      '',
      '![全幅架构图](cure-blob://vault/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 "架构")',
      '',
      '$$',
      'Y_{it} = \\beta_0 + \\beta_1 \\text{Treat}_{it} + \\varepsilon_{it}',
      '$$',
      '',
      '![[样本筛选说明#稳健性检验]]',
      '',
      '> [!IMPORTANT] 识别前提',
      '> 平行趋势检验在 $t < 0$ 区间均不显著。',
      '',
      '| 变量 | 系数估计 | 标准误 |',
      '| :--- | :---: | ---: |',
      '| 核心解释变量 `X\\|Z` | **0.412** | 0.038 |',
      '| 控制项 $\\lambda_i$ | ==已控制== | — |',
      '',
      '- [x] 完成基准回归',
      '- [ ] 补充安慰剂检验'
    ].join('\n');

    const initialUpdate = codec.buildMarkdownYjsUpdate([], richMarkdown);
    const reconciled = codec.reconcileYjsUpdatesToMarkdown([initialUpdate]);
    expect(reconciled).not.toBeNull();
    expect(reconciled!.title).toBe('异质性机制与模型设定');
    expect(reconciled!.contentMd).toBe(richMarkdown);

    // Causal incremental edit on top of existing update preserves vector clock causality & compacts cleanly
    const editedMd = `${richMarkdown}\n\n### 补充结论\n\n稳健性成立 [@chen2026spatial, p. 51]。`;
    const deltaUpdate = codec.buildMarkdownYjsUpdate([initialUpdate], editedMd);
    const compacted = codec.compactYjsUpdates(null, [initialUpdate, deltaUpdate]);
    expect(compacted).not.toBeNull();

    const fromCompacted = codec.reconcileYjsUpdatesToMarkdown([], compacted);
    expect(fromCompacted?.contentMd).toBe(editedMd);
  });

  it('reconciles standalone top-level image/cureImage/cureTable nodes emitted by legacy or mobile peers', () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment('content');
    doc.transact(() => {
      const img = new Y.XmlElement('cureImage');
      img.setAttribute('src', 'cure-blob://vault/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      img.setAttribute('alt', '实验结果');

      const tr = new Y.XmlElement('transclusionBlock');
      tr.setAttribute('raw', '![[附录A#数据来源]]');

      frag.insert(0, [img, tr]);
    });
    const update = Y.encodeStateAsUpdate(doc);
    doc.destroy();

    const res = codec.reconcileYjsUpdatesToMarkdown([update]);
    expect(res?.contentMd).toBe(
      '![实验结果](cure-blob://vault/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)\n\n![[附录A#数据来源]]'
    );
  });
});
