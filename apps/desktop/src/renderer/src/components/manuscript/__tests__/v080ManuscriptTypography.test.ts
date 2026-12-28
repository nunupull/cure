import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { solveMarginaliaLayoutDetailed } from '@cure/core';
import { PAPER_STOCKS, READING_VOICES } from '@cure/design-tokens/paper-stocks';
import { buildClientDocxBytes } from '../manuscriptClientDocx';
import { renderPreparedHtml } from '../manuscriptClientExport';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '../../../../../..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '../..');

type MainExporterMod = {
  exportManuscriptHtml: (input: {
    title: string;
    sections: Array<{
      id: string;
      title: string;
      depth: number;
      cards: Array<{
        id: string;
        contentMd: string;
        asides?: Array<{ id: string; relationLabel?: string; contentMd: string }>;
      }>;
    }>;
  }) => string;
};

function assertCjkSafeMonospaceCss(cssSource: string, label: string): void {
  const monoDecls = [...cssSource.matchAll(/font-family\s*:\s*([^;}{\r\n]*monospace)/gi)];
  expect(monoDecls.length, `${label} should declare at least one monospace rule`).toBeGreaterThan(0);
  for (const match of monoDecls) {
    const stack = match[1]!;
    expect(stack, `${label} monospace stack must include JetBrains Mono & Cascadia Mono`).toMatch(
      /JetBrains Mono.*Cascadia Mono/i
    );
    expect(stack, `${label} monospace stack must include CJK sans fallback before monospace`).toMatch(
      /(?:Noto Sans CJK SC|PingFang SC|Microsoft YaHei UI)[\s\S]*monospace$/i
    );
  }
}

describe('v0.8.0 Editorial Manuscript Typography, Two-Pass Marginalia & CJK Monospace Exporters', () => {
  it('prepends CJK sans-serif fallbacks before monospace in both main and client HTML exporters', async () => {
    const mainModPath = '../../../../../main' + '/manuscriptExport';
    const { exportManuscriptHtml } = (await import(mainModPath)) as MainExporterMod;
    const mainHtml = exportManuscriptHtml({
      title: '混排代码字体回归测试',
      sections: [
        {
          id: 's1',
          title: '第一章 代码与表格混排',
          depth: 1,
          cards: [
            {
              id: 'c1',
              contentMd: '行内代码 `const 阈值 = 42;` 与代码块：\n\n```ts\nconst 状态 = "已收敛";\n```',
              asides: [{ id: 'a1', relationLabel: '旁注', contentMd: '旁注内代码 `node:sqlite`' }]
            }
          ]
        }
      ]
    });
    assertCjkSafeMonospaceCss(mainHtml, 'main exportManuscriptHtml');
    expect(mainHtml).toContain('font-variant-numeric: tabular-nums');
    expect(mainHtml).toContain('max(12px, 0.875em)');

    const clientHtml = renderPreparedHtml(
      '客户端混排代码测试',
      [
        {
          title: '第一节',
          depth: 1,
          cards: [
            {
              bridgeNote: '',
              contentMd: '客户端行内 `const 中文键 = 1;`',
              citation: null,
              asides: [{ label: '旁注', contentMd: '`Y.Doc` 增量合并', citation: null }]
            }
          ]
        }
      ],
      [],
      new Map()
    );
    assertCjkSafeMonospaceCss(clientHtml, 'client renderPreparedHtml');
    expect(clientHtml).toContain('font-variant-numeric: tabular-nums');
    expect(clientHtml).toContain('max(12px, 0.875em)');
  });

  it('sets eastAsia Microsoft YaHei font fallback on client OOXML .docx inline code runs', () => {
    const bytes = buildClientDocxBytes({
      title: 'Docx 代码混排',
      chapters: [
        {
          title: '一',
          depth: 1,
          cards: [
            {
              bridgeNote: '',
              contentMd: '请核对 `数据库_WAL` 参数。',
              citation: null,
              asides: []
            }
          ]
        }
      ],
      bibliography: [],
      mediaMap: new Map()
    });
    const entries = unzipSync(bytes);
    const docXml = strFromU8(entries['word/document.xml']!);
    expect(docXml).toContain('w:ascii="Consolas"');
    expect(docXml).toContain('w:eastAsia="Microsoft YaHei"');
  });

  it('two-pass solveMarginaliaLayoutDetailed pulls late cascades above article bottomLimit without overlap', () => {
    // Three notes anchored near the bottom of an 520px article:
    // Forward pass alone would push n3 to 440 + 110 = 550 > 520; pass 2 pulls the cluster upward cleanly.
    const solved = solveMarginaliaLayoutDetailed(
      [
        { id: 'n1', anchorTop: 80, height: 90 },
        { id: 'n2', anchorTop: 410, height: 100 },
        { id: 'n3', anchorTop: 430, height: 110 }
      ],
      12,
      { bottomLimit: 520 }
    );
    const byId = new Map(solved.items.map((it) => [it.id, it.top]));
    expect(byId.get('n1')).toBe(80);
    expect(byId.get('n3')! + 110).toBeLessThanOrEqual(520);
    expect(byId.get('n2')! + 100 + 12).toBeLessThanOrEqual(byId.get('n3')!);
    expect(solved.bottom).toBe(520);

    // Worst-case overflow: when notes total height exceeds articleHeight, top never goes < 0 and bottom expands gutter minHeight
    const overflow = solveMarginaliaLayoutDetailed(
      [
        { id: 'm1', anchorTop: 10, height: 180 },
        { id: 'm2', anchorTop: 20, height: 180 }
      ],
      12,
      { bottomLimit: 240 }
    );
    expect(overflow.items[0]!.top).toBeGreaterThanOrEqual(0);
    expect(overflow.items[1]!.top).toBeGreaterThanOrEqual(overflow.items[0]!.top + 180 + 12);
    expect(overflow.bottom).toBe(overflow.items[1]!.top + 180);
  });

  it('guards nested table code, callout code, transclusion code, and citation chips at >= 12px in editorAcademic.css', () => {
    const cssPath = path.join(DESKTOP_ROOT, 'src/renderer/src/editor/editorAcademic.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    expect(css).toContain('var(--type-code, max(12px, 0.875em))');
    expect(css).toContain('var(--type-pre, max(12px, 0.86em))');
    expect(css).toContain('var(--type-table, max(12px, 0.92em))');
    expect(css).toContain('var(--type-chip, max(12px, 0.88em))');
    expect(css).not.toMatch(/font-size\s*:\s*(?:0*[1-9]|1[01])(?:\.\d+)?px\b/i);
  });

  it('keeps site/icon.svg and site/index.html synced with the 2-path 2D brand mark, package version, and 4 paper stocks', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const iconSvg = fs.readFileSync(path.join(REPO_ROOT, 'site/icon.svg'), 'utf8');
    const siteHtml = fs.readFileSync(path.join(REPO_ROOT, 'site/index.html'), 'utf8');
    expect(iconSvg).toContain('modular-golden-interlock');
    expect(iconSvg).toContain('#D9483B');
    expect(iconSvg).toContain('#F59E0B');
    expect((iconSvg.match(/<path\b/g) ?? []).length).toBe(2);

    expect(siteHtml).toContain(`"softwareVersion": "${pkg.version}"`);
    expect(siteHtml).toContain('grid-template-columns: 54fr 46fr');
    for (const stock of PAPER_STOCKS) {
      expect(siteHtml).toContain(`data-set-paper="${stock.id}"`);
    }
    for (const voice of READING_VOICES) {
      expect(siteHtml).toContain(`data-set-voice="${voice.id}"`);
    }
  });
});
