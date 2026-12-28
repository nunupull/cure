import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import {
  projectDeskToManuscript,
  type Annotation,
  type BlobMeta,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Source,
  type Thread
} from '@cure/core';
import {
  escapeHtml,
  escapeXml,
  exportManuscriptDocx,
  exportManuscriptHtml,
  exportManuscriptMarkdownBundle,
  parseCureBlobRef
} from '../manuscriptExport';

/** Builds a minimal valid PNG binary with an explicit IHDR width x height. */
function makeValidPngBytes(width = 640, height = 360): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const crc = Buffer.from([0x00, 0x00, 0x00, 0x00]);
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc, iend]);
}

/** Builds a minimal valid JPEG binary with an explicit SOF0 width x height. */
function makeValidJpegBytes(width = 800, height = 600): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const sof0 = Buffer.alloc(11);
  sof0[0] = 0xff;
  sof0[1] = 0xc0; // SOF0
  sof0.writeUInt16BE(9, 2); // segment length
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1; // components
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, sof0, eoi]);
}

/** Verifies XML tag balance and ensures no raw unescaped `&` or `<` leaks inside text content. */
function assertWellFormedXml(xml: string, label: string): void {
  expect(xml.startsWith('<?xml '), `${label} missing XML declaration`).toBe(true);
  // Every '&' must belong to a valid predefined XML entity
  const badAmp = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.exec(xml);
  expect(badAmp, `${label} contains unescaped ampersand: ${badAmp?.[0] ?? ''}`).toBeNull();
  // Disallowed XML 1.0 control chars must be absent
  expect(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml), `${label} contains illegal control char`).toBe(false);

  // Stack-based XML element balance check
  const tagRe = /<\/?([A-Za-z_][\w:.-]*)(\s[^<>]*?)?(\/?)>/g;
  const stack: string[] = [];
  for (const m of xml.replace(/^<\?xml[^?]*\?>\s*/, '').matchAll(tagRe)) {
    const full = m[0]!;
    const name = m[1]!;
    const selfClosing = m[3] === '/';
    if (full.startsWith('</')) {
      const top = stack.pop();
      expect(top, `${label} mismatched closing </${name}> (expected </${top}>)`).toBe(name);
    } else if (!selfClosing) {
      stack.push(name);
    }
  }
  expect(stack, `${label} has unclosed XML elements`).toEqual([]);
}

describe('manuscriptExport engine', () => {
  const tmpDirs: string[] = [];

  function createTempBlobsDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-ms-export-test-'));
    tmpDirs.push(dir);
    return dir;
  }

  function writeCasBlob(blobsDir: string, buf: Buffer): string {
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    fs.writeFileSync(path.join(blobsDir, sha256), buf);
    return sha256;
  }

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('parses cure-blob:// URLs strictly and rejects traversal or invalid hosts', () => {
    const validId = 'a'.repeat(64);
    expect(parseCureBlobRef(`cure-blob://vault/${validId}?type=image%2Fpng&filename=fig1.png`)).toEqual({
      blobId: validId,
      mimeHint: 'image/png',
      filenameHint: 'fig1.png'
    });
    expect(parseCureBlobRef(`cure-blob://${validId}`)).toEqual({
      blobId: validId,
      mimeHint: null,
      filenameHint: null
    });
    expect(parseCureBlobRef('cure-blob://vault/..%2F..%2Fsecret.png')).toBeNull();
    expect(parseCureBlobRef('cure-blob://vault/sub/nested')).toBeNull();
    expect(parseCureBlobRef('https://example.com/fig.png')).toBeNull();
  });

  it('builds standards-compliant OOXML .docx with headings, lists, quotes, images, footnotes, and XML escaping', () => {
    const blobsDir = createTempBlobsDir();
    const pngBuf = makeValidPngBytes(1120, 560); // > 560px wide -> scaled proportionally to 560x280
    const jpgBuf = makeValidJpegBytes(400, 300);
    const pngId = writeCasBlob(blobsDir, pngBuf);
    const jpgId = writeCasBlob(blobsDir, jpgBuf);

    const docxBytes = exportManuscriptDocx({
      title: '空间卡片与连续成稿：当 α < β & γ > δ 时\u000B的拓扑映射',
      blobsDir,
      blobs: [
        { blobId: pngId, filename: 'spatial-dag.png', mime: 'image/png' },
        { blobId: jpgId, filename: 'tufte-margin.jpg', mime: 'image/jpeg' }
      ],
      sections: [
        {
          id: 'sec-1',
          title: '第一章 二维拓扑到一维文序 & 断环不变量',
          depth: 1,
          cards: [
            {
              id: 'card-1',
              bridgeNote: '承上启下：观察 x < y & z > 0 的边界条件',
              contentMd: [
                '## 核心命题 & 形式化定义',
                '',
                '在 **局部优先** 架构中，*连续写作* 与 `SQLite <WAL> & HLC` 共同保证收敛，详见 [设计文档](https://example.org/spec?a=1&b=2) 与 [[双向投影|文序投影]]。',
                '',
                '- 无序要点 A & B',
                '- [x] 已验证跨页暂存 `staged_remote_fields`',
                '',
                '1. 第一步：Kahn 拓扑排序',
                '2. 第二步：行聚类 <48px> 断环',
                '',
                '> 引用段落：任何 "外部输入" 与 \'特殊符号\' <tag> & 实体都必须转义。',
                '',
                '```ts',
                'const ok = a < b && c > d;',
                '```',
                '',
                `![拓扑示意图](cure-blob://vault/${pngId}?type=image%2Fpng)`,
                '',
                `![重复引用同一张图](cure-blob://vault/${pngId})`,
                '',
                `![旁白配图](cure-blob://${jpgId})`
              ].join('\n'),
              citation: {
                sourceTitle: 'Tufte <Visual Display> & Quantitative Info',
                author: 'Edward R. Tufte',
                page: 42,
                quote: 'Side-by-side marginalia eliminate context switching <p.42> & footnote hunting.'
              },
              asides: [
                {
                  id: 'aside-1',
                  relationLabel: '反例 & 边界',
                  contentMd: '若存在环路 `A -> B -> A` 且权重 < 0，按 **空间 Z 序** 确定性断环。',
                  citation: {
                    sourceTitle: 'Graph Drawing & Ordering',
                    page: 17
                  }
                }
              ]
            }
          ]
        }
      ]
    });

    const files = unzipSync(docxBytes);
    const entryNames = Object.keys(files);
    expect(entryNames).toContain('[Content_Types].xml');
    expect(entryNames).toContain('_rels/.rels');
    expect(entryNames).toContain('word/document.xml');
    expect(entryNames).toContain('word/styles.xml');
    expect(entryNames).toContain('word/footnotes.xml');
    expect(entryNames).toContain('word/numbering.xml');
    expect(entryNames).toContain('word/_rels/document.xml.rels');
    expect(entryNames).toContain('word/media/image1.png');
    expect(entryNames).toContain('word/media/image2.jpg');
    // Same PNG referenced twice must be deduplicated to a single media entry
    expect(entryNames.filter((n) => n.startsWith('word/media/'))).toHaveLength(2);
    expect(Buffer.from(files['word/media/image1.png']!).equals(pngBuf)).toBe(true);
    expect(Buffer.from(files['word/media/image2.jpg']!).equals(jpgBuf)).toBe(true);

    const dec = (name: string) => Buffer.from(files[name]!).toString('utf8');
    const xmlParts = [
      '[Content_Types].xml',
      '_rels/.rels',
      'word/document.xml',
      'word/styles.xml',
      'word/footnotes.xml',
      'word/numbering.xml',
      'word/_rels/document.xml.rels'
    ];
    for (const part of xmlParts) {
      assertWellFormedXml(dec(part), part);
    }

    const docXml = dec('word/document.xml');
    const fnXml = dec('word/footnotes.xml');
    const relsXml = dec('word/_rels/document.xml.rels');

    // Escaped special chars & stripped \u000B vertical tab
    expect(docXml).toContain('当 α &lt; β &amp; γ &gt; δ 时');
    expect(docXml).toContain('SQLite &lt;WAL&gt; &amp; HLC');
    expect(docXml).toContain('const ok = a &lt; b &amp;&amp; c &gt; d;');
    expect(docXml).toContain('文序投影');

    // Headings, bold, italic, list numbering, blockquote, code block
    expect(docXml).toContain('<w:pStyle w:val="Title"/>');
    expect(docXml).toContain('<w:pStyle w:val="Heading1"/>');
    expect(docXml).toContain('<w:pStyle w:val="Heading3"/>'); // H2 shifted by section depth 1 -> Heading3
    expect(docXml).toContain('<w:b/>');
    expect(docXml).toContain('<w:i/>');
    expect(docXml).toContain('<w:pStyle w:val="Quote"/>');
    expect(docXml).toContain('<w:pStyle w:val="CodeBlock"/>');
    expect(docXml).toContain('<w:numId w:val="1"/>');
    expect(docXml).toContain('<w:numId w:val="2"/>');

    // Scaled PNG extent: 1120x560 -> 560x280 px * 9525 EMU/px = 5334000 x 2667000
    expect(docXml).toContain('cx="5334000" cy="2667000"');
    expect(docXml).toContain('r:embed="rIdImg1"');
    expect(docXml).toContain('r:embed="rIdImg2"');
    expect(relsXml).toContain('Id="rIdImg1"');
    expect(relsXml).toContain('Target="media/image1.png"');
    expect(relsXml).toContain('Target="https://example.org/spec?a=1&amp;b=2"');

    // Real Word footnotes for both literature source quote and margin 旁注
    expect(docXml).toContain('<w:footnoteReference w:id="1"/>');
    expect(docXml).toContain('<w:footnoteReference w:id="2"/>');
    expect(fnXml).toContain('w:type="separator" w:id="-1"');
    expect(fnXml).toContain('w:type="continuationSeparator" w:id="0"');
    expect(fnXml).toContain('<w:footnote w:id="1">');
    expect(fnXml).toContain('Tufte &lt;Visual Display&gt; &amp; Quantitative Info');
    expect(fnXml).toContain('第 42 页');
    expect(fnXml).toContain('&lt;p.42&gt; &amp; footnote hunting.');
    expect(fnXml).toContain('<w:footnote w:id="2">');
    expect(fnXml).toContain('【旁注 · 反例 &amp; 边界】');

    // Byte-for-byte determinism across repeated invocations
    const secondBytes = exportManuscriptDocx({
      title: '空间卡片与连续成稿：当 α < β & γ > δ 时\u000B的拓扑映射',
      blobsDir,
      blobs: [
        { blobId: pngId, filename: 'spatial-dag.png', mime: 'image/png' },
        { blobId: jpgId, filename: 'tufte-margin.jpg', mime: 'image/jpeg' }
      ],
      sections: [
        {
          id: 'sec-1',
          title: '第一章 二维拓扑到一维文序 & 断环不变量',
          depth: 1,
          cards: [
            {
              id: 'card-1',
              bridgeNote: '承上启下：观察 x < y & z > 0 的边界条件',
              contentMd: [
                '## 核心命题 & 形式化定义',
                '',
                '在 **局部优先** 架构中，*连续写作* 与 `SQLite <WAL> & HLC` 共同保证收敛，详见 [设计文档](https://example.org/spec?a=1&b=2) 与 [[双向投影|文序投影]]。',
                '',
                '- 无序要点 A & B',
                '- [x] 已验证跨页暂存 `staged_remote_fields`',
                '',
                '1. 第一步：Kahn 拓扑排序',
                '2. 第二步：行聚类 <48px> 断环',
                '',
                '> 引用段落：任何 "外部输入" 与 \'特殊符号\' <tag> & 实体都必须转义。',
                '',
                '```ts',
                'const ok = a < b && c > d;',
                '```',
                '',
                `![拓扑示意图](cure-blob://vault/${pngId}?type=image%2Fpng)`,
                '',
                `![重复引用同一张图](cure-blob://vault/${pngId})`,
                '',
                `![旁白配图](cure-blob://${jpgId})`
              ].join('\n'),
              citation: {
                sourceTitle: 'Tufte <Visual Display> & Quantitative Info',
                author: 'Edward R. Tufte',
                page: 42,
                quote: 'Side-by-side marginalia eliminate context switching <p.42> & footnote hunting.'
              },
              asides: [
                {
                  id: 'aside-1',
                  relationLabel: '反例 & 边界',
                  contentMd: '若存在环路 `A -> B -> A` 且权重 < 0，按 **空间 Z 序** 确定性断环。',
                  citation: {
                    sourceTitle: 'Graph Drawing & Ordering',
                    page: 17
                  }
                }
              ]
            }
          ]
        }
      ]
    });
    expect(Buffer.from(docxBytes).equals(Buffer.from(secondBytes))).toBe(true);
  });

  it('builds self-contained editorial HTML (>=14px body, >=12px margin, @media print, base64 media cap)', () => {
    const blobsDir = createTempBlobsDir();
    const smallPng = makeValidPngBytes(120, 80);
    const largePng = Buffer.concat([makeValidPngBytes(120, 80), Buffer.alloc(4096, 0x41)]);
    const smallId = writeCasBlob(blobsDir, smallPng);
    const largeId = writeCasBlob(blobsDir, largePng);

    const html = exportManuscriptHtml({
      title: '排版文稿 <2026> & 审校稿',
      blobsDir,
      maxInlineImageBytes: 2048,
      sections: [
        {
          id: 's1',
          title: '第一节 印刷与边栏对照',
          cards: [
            {
              id: 'c1',
              contentMd: [
                '正文验证：`a < b & c > d`，以及不安全协议过滤 [外部链接](not-a-valid-scheme:test)。',
                '',
                `![小图](cure-blob://vault/${smallId})`,
                '',
                `![超限大图](cure-blob://vault/${largeId})`
              ].join('\n\n'),
              asides: [
                {
                  id: 'a1',
                  relationLabel: '批注',
                  contentMd: '右侧边栏旁注内容，包含 **加粗** 与 `<标签>` 转义。'
                }
              ]
            }
          ]
        }
      ]
    });

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<title>排版文稿 &lt;2026&gt; &amp; 审校稿</title>');
    expect(html).toContain('@media print');
    expect(html).toContain('break-inside: avoid');
    expect(html).toContain('class="cure-margin-col"');
    expect(html).toContain('[1] 批注');
    expect(html).toContain('&lt;标签&gt;');
    expect(html).not.toContain('href="not-a-valid-scheme:test"');
    expect(html).toContain(`data:image/png;base64,${smallPng.toString('base64')}`);
    expect(html).toContain('图片超出单文件内联体积上限');
    expect(html).not.toContain(largePng.toString('base64'));

    // Enforce hard >= 12px typography floor across every CSS font-size rule (>=14px body, >=12px margin)
    const fontSizes = [...html.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
    expect(fontSizes.length).toBeGreaterThan(5);
    for (const px of fontSizes) {
      expect(px).toBeGreaterThanOrEqual(12);
    }
    expect(html).toContain('font-size: 16px');

    expect(escapeXml('A & B < C > "D" \'E\'\u0000')).toBe('A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos;');
    expect(escapeHtml('A & B < C > "D" \'E\'\u000C')).toBe('A &amp; B &lt; C &gt; &quot;D&quot; &#39;E&#39;');
  });

  it('projects a full Desk (including asset image cards & citations) into a portable Markdown + assets ZIP', () => {
    const blobsDir = createTempBlobsDir();
    const figPng = makeValidPngBytes(320, 200);
    const asideJpg = makeValidJpegBytes(240, 180);
    const figId = writeCasBlob(blobsDir, figPng);
    const asideImgId = writeCasBlob(blobsDir, asideJpg);

    const now = 1_760_000_000_000;
    const desk: Desk = {
      id: 'desk-1',
      title: '二维空间与长文导出验收',
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    const folios: Folio[] = [
      {
        id: 'folio-1',
        deskId: desk.id,
        parentFolioId: null,
        title: '实验与证据',
        tint: 'default',
        x: 0,
        y: 0,
        width: 800,
        height: 500,
        isCollapsed: false,
        orderKey: 'a0',
        zIndex: 1,
        deletedAtHlc: null
      }
    ];
    const leaves: Leaf[] = [
      {
        id: 'leaf-body',
        title: '主论点',
        plainText: '主论点 空间白板与连续长文共享同一份原子卡片。',
        contentMd: `## 主论点\n\n空间白板与连续长文共享同一份原子卡片。\n\n![行内架构图](cure-blob://vault/${figId})`,
        tags: [],
        status: 'note',
        sourceId: 'src-1',
        sourcePage: 19,
        sourceAnnotationId: 'ann-1',
        daybookDate: null,
        createdBy: 'user',
        kind: 'note',
        widgetCode: '',
        widgetData: {},
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      },
      {
        id: 'leaf-asset-img',
        title: '实验曲线图',
        plainText: '实验曲线图',
        contentMd: '## 实验曲线图\n\n> 附件：curve plot.png',
        tags: [],
        status: 'note',
        sourceId: null,
        sourcePage: null,
        sourceAnnotationId: null,
        daybookDate: null,
        createdBy: 'user',
        kind: 'asset',
        widgetCode: '',
        widgetData: {
          assetType: 'image',
          blobId: figId,
          filename: 'curve plot.png',
          mime: 'image/png',
          caption: '图 2：吞吐量随批量大小收敛曲线'
        },
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      },
      {
        id: 'leaf-aside',
        title: '方法细节',
        plainText: '采样窗口为 50 次快照。',
        contentMd: `采样窗口为 50 次快照。\n\n![旁注配图](cure-blob://vault/${asideImgId})`,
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
      }
    ];
    const placements: Placement[] = [
      {
        id: 'pl-1',
        deskId: desk.id,
        leafId: 'leaf-body',
        folioId: 'folio-1',
        x: 40,
        y: 60,
        width: 300,
        height: 200,
        isAutoHeight: true,
        isFolded: false,
        tint: 'default',
        flowRole: 'body',
        orderKey: 'a0',
        bridgeNote: '首先考察核心不变量：',
        headingShift: 0,
        zIndex: 10,
        deletedAtHlc: null
      },
      {
        id: 'pl-2',
        deskId: desk.id,
        leafId: 'leaf-asset-img',
        folioId: 'folio-1',
        x: 40,
        y: 300,
        width: 300,
        height: 220,
        isAutoHeight: true,
        isFolded: false,
        tint: 'default',
        flowRole: 'body',
        orderKey: 'a1',
        bridgeNote: '',
        headingShift: 0,
        zIndex: 11,
        deletedAtHlc: null
      },
      {
        id: 'pl-aside',
        deskId: desk.id,
        leafId: 'leaf-aside',
        folioId: 'folio-1',
        x: 420,
        y: 60,
        width: 260,
        height: 160,
        isAutoHeight: true,
        isFolded: false,
        tint: 'celadon',
        flowRole: 'aside',
        orderKey: 'a2',
        bridgeNote: '',
        headingShift: 0,
        zIndex: 12,
        deletedAtHlc: null
      }
    ];
    const threads: Thread[] = [
      {
        id: 'th-spine',
        deskId: desk.id,
        kind: 'spine',
        fromType: 'placement',
        fromId: 'pl-1',
        fromSide: 'bottom',
        toType: 'placement',
        toId: 'pl-2',
        toSide: 'top',
        routeStyle: 'curve',
        label: '',
        tint: 'default',
        controlPoints: [],
        deletedAtHlc: null
      },
      {
        id: 'th-ref',
        deskId: desk.id,
        kind: 'reference',
        fromType: 'placement',
        fromId: 'pl-1',
        fromSide: 'right',
        toType: 'placement',
        toId: 'pl-aside',
        toSide: 'left',
        routeStyle: 'curve',
        label: '实验参数',
        tint: 'celadon',
        controlPoints: [],
        deletedAtHlc: null
      }
    ];
    const sources: Source[] = [
      {
        id: 'src-1',
        kind: 'pdf',
        title: 'Local-First Software Architecture',
        url: null,
        blobId: null,
        contentMd: '',
        contentHtml: '',
        excerpt: '',
        pageCount: 30,
        author: 'Kleppmann et al.',
        siteName: '',
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      }
    ];
    const annotations: Annotation[] = [
      {
        id: 'ann-1',
        sourceId: 'src-1',
        kind: 'pdf_text',
        page: 19,
        rotation: 0,
        rects: [],
        quote: 'Data ownership requires local storage that works offline indefinitely.',
        note: '',
        color: 'amber',
        anchorPrefix: '',
        anchorSuffix: '',
        sortKey: 'a0',
        leafId: 'leaf-body',
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      }
    ];
    const blobs: BlobMeta[] = [
      {
        blobId: figId,
        mime: 'image/png',
        size: figPng.byteLength,
        filename: 'curve plot.png',
        isUploaded: true,
        localPresent: true,
        createdAt: now
      },
      {
        blobId: asideImgId,
        mime: 'image/jpeg',
        size: asideJpg.byteLength,
        filename: 'sampling.jpg',
        isUploaded: true,
        localPresent: true,
        createdAt: now
      }
    ];

    const projection = projectDeskToManuscript({
      desk,
      placements,
      folios,
      threads,
      leavesById: new Map(leaves.map((l) => [l.id, l]))
    });

    const bundleZip = exportManuscriptMarkdownBundle({
      projection,
      sources,
      annotations,
      blobs,
      blobsDir
    });
    const unzipped = unzipSync(bundleZip);
    const mdText = Buffer.from(unzipped['manuscript.md']!).toString('utf8');

    const expectedFigAsset = `assets/${figId.slice(0, 12)}-curve-plot.png`;
    const expectedAsideAsset = `assets/${asideImgId.slice(0, 12)}-sampling.jpg`;
    expect(Object.keys(unzipped).sort()).toEqual(
      ['manuscript.md', expectedAsideAsset, expectedFigAsset].sort()
    );
    expect(Buffer.from(unzipped[expectedFigAsset]!).equals(figPng)).toBe(true);
    expect(Buffer.from(unzipped[expectedAsideAsset]!).equals(asideJpg)).toBe(true);

    expect(mdText).toContain('# 二维空间与长文导出验收');
    expect(mdText).toContain('## 实验与证据');
    expect(mdText).toContain('*首先考察核心不变量：*');
    expect(mdText).toContain(`![行内架构图](${expectedFigAsset})`);
    expect(mdText).toContain(`![实验曲线图](${expectedFigAsset})`);
    expect(mdText).toContain('*图 2：吞吐量随批量大小收敛曲线*');
    expect(mdText).not.toContain('cure-blob://');
    expect(mdText).toContain('[^1][^2]');
    expect(mdText).toContain('[^1]: 来源：《Local-First Software Architecture》（Kleppmann et al.），第 19 页：“Data ownership requires local storage that works offline indefinitely.”');
    expect(mdText).toContain('[^2]: **实验参数**：采样窗口为 50 次快照。');
    expect(mdText).toContain(`![旁注配图](${expectedAsideAsset})`);

    // Also verify .docx export from the exact same projected Desk embeds the asset card image & footnotes
    const projectedDocx = unzipSync(
      exportManuscriptDocx({ projection, sources, annotations, blobs, blobsDir })
    );
    expect(Object.keys(projectedDocx)).toContain('word/media/image1.png');
    const projectedFnXml = Buffer.from(projectedDocx['word/footnotes.xml']!).toString('utf8');
    expect(projectedFnXml).toContain('Local-First Software Architecture');
    expect(projectedFnXml).toContain('【旁注 · 实验参数】');
  });

  it('renders native OOXML <w:tbl> Word tables, expands cycle-safe ![[卡片#小节]] transclusions, and compiles GB/T 7714 & APA 7 参考文献', async () => {
    const { exportManuscriptPlainMarkdown } = await import('../manuscriptExport');
    const { buildClientDocxBytes } = await import(
      '../../renderer/src/components/manuscript/manuscriptClientDocx'
    );
    const { compileManuscriptCitations, embedBibMetaInHtml, parseBibTeX } = await import('@cure/core');

    const bibEntries = parseBibTeX(`
      @article{vaswani2017attention,
        title = {Attention Is All You Need},
        author = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki and Uszkoreit, Jakob},
        journal = {Advances in Neural Information Processing Systems},
        volume = {30},
        pages = {5998--6008},
        year = {2017},
        doi = {10.48550/arXiv.1706.03762}
      }
      @book{kleppmann2017ddia,
        title = {Designing Data-Intensive Applications},
        author = {Kleppmann, Martin},
        publisher = {O'Reilly Media},
        year = {2017}
      }
    `);

    const sources: Source[] = bibEntries.map((meta, idx) => ({
      id: `src-bib-${idx}`,
      kind: 'pdf',
      title: meta.title,
      url: meta.url || null,
      blobId: null,
      contentMd: '',
      contentHtml: embedBibMetaInHtml('', meta),
      excerpt: '',
      pageCount: 20,
      author: meta.authorText,
      siteName: meta.containerTitle || meta.publisher,
      createdAt: 1_700_000_000_000 + idx,
      updatedAt: 1_700_000_000_000 + idx,
      deletedAtHlc: null
    }));

    const leaves: Leaf[] = [
      {
        id: 'leaf-metrics',
        title: '评测指标表',
        plainText: '评测结果',
        contentMd: [
          '### 吞吐对比表',
          '',
          '| 架构方案 | 复杂度 | 延迟中位数 |',
          '| :--- | :---: | ---: |',
          '| **基线模型** | $O(n^2)$ | `14.2 ms` |',
          '| *改进模型* | $O(n \\log n)$ | `3.1 ms` |',
          '',
          '![[主文卡片]]'
        ].join('\n'),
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
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        deletedAtHlc: null
      },
      {
        id: 'leaf-main',
        title: '主文卡片',
        plainText: '主文',
        contentMd: [
          '注意力架构在长序列建模上展现出显著优势 [@vaswani2017attention, p. 4]，结合本地优先复制协议 [@kleppmann2017ddia, pp. 152-156] 可得如下结果：',
          '',
          '![[评测指标表#吞吐对比表]]'
        ].join('\n'),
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
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        deletedAtHlc: null
      }
    ];

    const baseInput = {
      title: 'v0.5.0 学术表格、嵌入与参考文献导出测试',
      leaves,
      sources,
      sections: [
        {
          id: 'sec-1',
          title: '实验分析',
          depth: 1,
          cards: [{ id: 'card-1', leafId: 'leaf-main', title: '主文卡片', contentMd: leaves[1]!.contentMd }]
        }
      ]
    };

    // 1) GB/T 7714 .docx verification (native <w:tbl> + transclusion expansion + cycle guard + [1] bibliography)
    const gbtDocx = unzipSync(exportManuscriptDocx({ ...baseInput, citationStyle: 'gbt7714' }));
    const gbtDocXml = Buffer.from(gbtDocx['word/document.xml']!).toString('utf8');
    expect(gbtDocXml).toContain('<w:tbl>');
    expect(gbtDocXml).toContain('<w:tblGrid>');
    expect(gbtDocXml).toContain('<w:tblHeader/>');
    expect(gbtDocXml).toContain('w:fill="F1EFEA"');
    expect(gbtDocXml).toContain('<w:jc w:val="left"/>');
    expect(gbtDocXml).toContain('<w:jc w:val="center"/>');
    expect(gbtDocXml).toContain('<w:jc w:val="right"/>');
    expect(gbtDocXml).toContain('基线模型');
    expect(gbtDocXml).toContain('14.2 ms');
    // Cycle `leaf-main -> leaf-metrics -> leaf-main` stopped cleanly without infinite recursion
    expect(gbtDocXml).toContain('已跳过循环嵌入：主文卡片');
    expect(gbtDocXml).toContain('[1, p. 4]');
    expect(gbtDocXml).toContain('[2, pp. 152-156]');
    expect(gbtDocXml).toContain('参考文献');
    expect(gbtDocXml).toContain('[1] Vaswani Ashish');
    expect(gbtDocXml).toContain('Attention Is All You Need[J]');

    // 2) APA 7 .docx & .md & .html verification
    const apaDocx = unzipSync(exportManuscriptDocx({ ...baseInput, citationStyle: 'apa7' }));
    const apaDocXml = Buffer.from(apaDocx['word/document.xml']!).toString('utf8');
    expect(apaDocXml).toContain('(Vaswani et al., 2017, p. 4)');
    expect(apaDocXml).toContain('(Kleppmann, 2017, pp. 152-156)');
    expect(apaDocXml).toContain('Kleppmann, M. (2017). Designing Data-Intensive Applications.');

    const apaHtml = exportManuscriptHtml({ ...baseInput, citationStyle: 'apa7' });
    expect(apaHtml).toContain('<table class="cure-table">');
    expect(apaHtml).toContain('style="text-align:center"');
    expect(apaHtml).toContain('参考文献');
    expect(apaHtml).toContain('Attention Is All You Need');

    const plainMd = exportManuscriptPlainMarkdown({ ...baseInput, citationStyle: 'gbt7714' });
    expect(plainMd).toContain('| 架构方案 | 复杂度 | 延迟中位数 |');
    expect(plainMd).toContain('## 参考文献');
    expect(plainMd).toContain('[1] Vaswani Ashish');

    // 3) Client-fallback .docx builder (`manuscriptClientDocx.ts`) ALSO emits real <w:tbl> & 参考文献
    const compiled = compileManuscriptCitations([leaves[1]!.contentMd], sources, 'gbt7714');
    const clientDocx = unzipSync(
      buildClientDocxBytes({
        title: '客户端表格导出校验',
        chapters: [
          {
            title: '第一节',
            depth: 1,
            cards: [
              {
                bridgeNote: '',
                contentMd: '| 指标 | 数值 |\n| :--- | ---: |\n| **精度** | `99.4%` |',
                citation: null,
                asides: []
              }
            ]
          }
        ],
        bibliography: compiled.entries,
        mediaMap: new Map()
      })
    );
    const clientXml = Buffer.from(clientDocx['word/document.xml']!).toString('utf8');
    expect(clientXml).toContain('<w:tbl>');
    expect(clientXml).toContain('<w:tblHeader/>');
    expect(clientXml).toContain('<w:jc w:val="right"/>');
    expect(clientXml).toContain('99.4%');
    expect(clientXml).toContain('参考文献');

    // 4) v0.6.0 BibTeX `.bib` export (`serializeBibTeX` full-library vs `exportManuscriptBibTeX` cited-only) + MathML HTML
    const { exportManuscriptBibTeX, serializeBibTeX } = await import('../manuscriptExport');
    const uncitedWebSource: Source = {
      id: 'src-uncited-web',
      kind: 'web',
      title: 'Uncited Archival Field Note',
      url: 'https://example.org/field-note',
      blobId: null,
      contentMd: '',
      contentHtml: '',
      excerpt: 'Field observation summary',
      pageCount: 0,
      author: 'Lin, Mei',
      siteName: 'Research Archive',
      createdAt: 1_700_000_000_999,
      updatedAt: 1_700_000_000_999,
      deletedAtHlc: null
    };
    const allThreeSources = [...sources, uncitedWebSource];

    // Full-library `.bib` export round-trips all 3 sources back through `parseBibTeX`
    const fullBib = serializeBibTeX(allThreeSources);
    const reparsedFull = parseBibTeX(fullBib);
    expect(reparsedFull).toHaveLength(3);
    expect(reparsedFull.map((e) => e.citekey)).toContain('vaswani2017attention');
    expect(reparsedFull.map((e) => e.citekey)).toContain('kleppmann2017ddia');
    expect(reparsedFull.find((e) => e.citekey === 'vaswani2017attention')?.doi).toBe(
      '10.48550/arXiv.1706.03762'
    );

    // Manuscript `.bib` export is strictly `cited-only` (excludes `uncitedWebSource`, returns '' when uncited)
    const citedOnlyBib = exportManuscriptBibTeX({ ...baseInput, sources: allThreeSources });
    const reparsedCited = parseBibTeX(citedOnlyBib);
    expect(reparsedCited.map((e) => e.citekey)).toEqual([
      'vaswani2017attention',
      'kleppmann2017ddia'
    ]);
    expect(
      exportManuscriptBibTeX({
        title: '无引用文稿',
        sources: allThreeSources,
        cards: [{ id: 'c-plain', contentMd: '无任何引用键的正文。' }]
      })
    ).toBe('');

    // HTML export emits native W3C MathML (`<math ...>`) safe for `javascript: false` offscreen `printToPDF`
    expect(apaHtml).toContain('<math');
    expect(apaHtml).toContain('O(n^2)');
  });
});
