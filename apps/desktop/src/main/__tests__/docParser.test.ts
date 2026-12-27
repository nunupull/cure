import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  classifyFile,
  decodeTextBuffer,
  formatFileSize,
  getSourceKindBadge,
  isProbableJsonCanvas,
  normalizeExternalUrl,
  parseLeafAssetData,
  parseVideoEmbedUrl
} from '@cure/core';
import { parseDocumentBuffer } from '../docParser';

function buildMinimalDocx(): Uint8Array {
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      </Types>`
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    ),
    'word/_rels/document.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      </Relationships>`
    ),
    'word/styles.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:style w:type="paragraph" w:styleId="Heading1">
          <w:name w:val="heading 1"/>
        </w:style>
      </w:styles>`
    ),
    'docProps/core.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:creator>林研究员</dc:creator>
      </cp:coreProperties>`
    ),
    'word/document.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p>
            <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
            <w:r><w:t>离线知识库设计笔记</w:t></w:r>
          </w:p>
          <w:p>
            <w:r><w:t>这是一段包含 English terms 与中文段落的 DOCX 文档内容。</w:t></w:r>
          </w:p>
        </w:body>
      </w:document>`
    )
  });
}

function buildMinimalEpub(): Uint8Array {
  // 1x1 transparent PNG
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
  return zipSync({
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles>
          <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
        </rootfiles>
      </container>`
    ),
    'OEBPS/content.opf': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>书案漫谈</dc:title>
          <dc:creator>陈某</dc:creator>
        </metadata>
        <manifest>
          <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
          <item id="fig1" href="images/fig1.png" media-type="image/png"/>
        </manifest>
        <spine>
          <itemref idref="ch1"/>
          <itemref idref="ch2"/>
        </spine>
      </package>`
    ),
    'OEBPS/text/ch1.xhtml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <html xmlns="http://www.w3.org/1999/xhtml">
        <head>
          <title>第一章 起步</title>
          <style>body { color: red; }</style>
          <script>alert("xss")</script>
        </head>
        <body>
          <h1>第一章 起步</h1>
          <p>第一段正文内容。</p>
          <img src="../images/fig1.png" alt="示意图"/>
          <script>window.evil = true;</script>
        </body>
      </html>`
    ),
    'OEBPS/text/ch2.xhtml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <html xmlns="http://www.w3.org/1999/xhtml">
        <head><title>第二章 深入</title></head>
        <body>
          <p onclick="bad()">第二章的正文内容。</p>
        </body>
      </html>`
    ),
    'OEBPS/images/fig1.png': new Uint8Array(tinyPng)
  });
}

function buildMinimalPptx(): Uint8Array {
  return zipSync({
    'ppt/slides/slide1.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree><p:sp><p:txBody>
          <a:p><a:r><a:t>项目复盘 &amp; 规划</a:t></a:r></a:p>
          <a:p><a:r><a:t>第一页要点：A &lt; B</a:t></a:r></a:p>
        </p:txBody></p:sp></p:spTree></p:cSld>
      </p:sld>`
    ),
    'ppt/slides/slide2.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree><p:sp><p:txBody>
          <a:p><a:r><a:t>第二页总结</a:t></a:r></a:p>
        </p:txBody></p:sp></p:spTree></p:cSld>
      </p:sld>`
    ),
    'ppt/notesSlides/notesSlide1.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree><p:sp><p:txBody>
          <a:p><a:r><a:t>记得补充演示数据</a:t></a:r></a:p>
          <a:p><a:fld id="{1}" type="slidenum"><a:t>1</a:t></a:fld></a:p>
        </p:txBody></p:sp></p:spTree></p:cSld>
      </p:notes>`
    )
  });
}

function buildMinimalXlsx(): Uint8Array {
  return zipSync({
    'xl/sharedStrings.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <si><t>指标</t></si>
        <si><t>数值</t></si>
        <si><t>月活</t></si>
        <si><t>地区</t></si>
      </sst>`
    ),
    'xl/workbook.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets>
          <sheet name="核心指标" sheetId="1" r:id="rId1"/>
          <sheet name="区域明细" sheetId="2" r:id="rId2"/>
        </sheets>
      </workbook>`
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
      </Relationships>`
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1">
            <c r="A1" t="s"><v>0</v></c>
            <c r="B1" t="s"><v>1</v></c>
          </row>
          <row r="2">
            <c r="A2" t="s"><v>2</v></c>
            <c r="B2"><v>1280</v></c>
          </row>
        </sheetData>
      </worksheet>`
    ),
    'xl/worksheets/sheet2.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1">
            <c r="A1" t="s"><v>3</v></c>
            <c r="B1" t="inlineStr"><is><t>状态</t></is></c>
          </row>
          <row r="2">
            <c r="A2" t="inlineStr"><is><t>华东</t></is></c>
            <c r="B2" t="b"><v>1</v></c>
          </row>
        </sheetData>
      </worksheet>`
    )
  });
}

describe('core/assets helpers', () => {
  it('classifies images, media, documents, code, special files, and unknown binaries', () => {
    expect(classifyFile('diagram.PNG')).toMatchObject({
      assetType: 'image',
      ext: 'png',
      mime: 'image/png',
      sourceKind: null,
      formatLabel: 'PNG',
      canOpenInReadingHub: false,
      isTextBased: false
    });

    expect(classifyFile('clip.mp4')).toMatchObject({
      assetType: 'video',
      ext: 'mp4',
      formatLabel: 'MP4',
      canOpenInReadingHub: false
    });

    expect(classifyFile('interview.flac')).toMatchObject({
      assetType: 'audio',
      ext: 'flac',
      formatLabel: 'FLAC',
      canOpenInReadingHub: false
    });

    expect(classifyFile('paper.pdf')).toMatchObject({
      assetType: 'pdf',
      ext: 'pdf',
      sourceKind: 'pdf',
      formatLabel: 'PDF',
      canOpenInReadingHub: true,
      isTextBased: false
    });

    expect(classifyFile('report.docx')).toMatchObject({
      assetType: 'document',
      sourceKind: 'docx',
      formatLabel: 'DOCX',
      canOpenInReadingHub: true
    });

    expect(classifyFile('book.epub')).toMatchObject({
      assetType: 'document',
      sourceKind: 'epub',
      formatLabel: 'EPUB',
      canOpenInReadingHub: true
    });

    expect(classifyFile('deck.pptx')).toMatchObject({
      assetType: 'document',
      sourceKind: 'slides',
      formatLabel: 'PPTX',
      canOpenInReadingHub: true
    });

    expect(classifyFile('sheet.xlsx')).toMatchObject({
      assetType: 'document',
      sourceKind: 'spreadsheet',
      formatLabel: 'XLSX',
      canOpenInReadingHub: true
    });

    expect(classifyFile('data.csv')).toMatchObject({
      assetType: 'document',
      sourceKind: 'spreadsheet',
      formatLabel: 'CSV',
      canOpenInReadingHub: true,
      isTextBased: true
    });

    expect(classifyFile('readme.mdx')).toMatchObject({
      assetType: 'document',
      sourceKind: 'markdown',
      formatLabel: 'MD',
      canOpenInReadingHub: true,
      isTextBased: true
    });

    expect(classifyFile('captions.srt')).toMatchObject({
      assetType: 'document',
      sourceKind: 'text',
      formatLabel: 'SRT',
      canOpenInReadingHub: true,
      isTextBased: true
    });

    expect(classifyFile('src/main.tsx')).toMatchObject({
      assetType: 'code',
      ext: 'tsx',
      language: 'tsx',
      sourceKind: null,
      canOpenInReadingHub: false,
      isTextBased: true
    });

    expect(classifyFile('Dockerfile')).toMatchObject({
      assetType: 'code',
      ext: 'dockerfile',
      language: 'dockerfile',
      isTextBased: true
    });

    expect(classifyFile('.env.local')).toMatchObject({
      assetType: 'code',
      ext: 'env',
      language: 'dotenv',
      isTextBased: true
    });

    expect(classifyFile('archive.zip')).toMatchObject({
      assetType: 'file',
      ext: 'zip',
      sourceKind: null,
      formatLabel: 'ZIP',
      canOpenInReadingHub: false
    });

    expect(classifyFile('README_BIN')).toMatchObject({
      assetType: 'file',
      ext: '',
      formatLabel: 'FILE',
      canOpenInReadingHub: false
    });

    // Unknown / non-browser binary stays 'file' even with vendor image MIME
    expect(classifyFile('mockup.psd', 'image/vnd.adobe.photoshop')).toMatchObject({
      assetType: 'file',
      ext: 'psd',
      formatLabel: 'PSD',
      canOpenInReadingHub: false
    });

    // MIME fallback when filename has no extension
    expect(classifyFile('pasted', 'image/webp')).toMatchObject({
      assetType: 'image',
      ext: 'webp',
      mime: 'image/webp',
      formatLabel: 'WEBP'
    });
  });

  it('normalizes LeafAssetData and rejects invalid inputs', () => {
    expect(parseLeafAssetData(null)).toBeNull();
    expect(parseLeafAssetData({})).toBeNull();
    expect(parseLeafAssetData({ assetType: 'unknown' })).toBeNull();

    expect(
      parseLeafAssetData({
        assetType: 'document',
        blobId: ' blob-1 ',
        filename: 'notes.docx',
        ext: '.DOCX',
        size: 1234.9,
        width: -10,
        height: 400,
        pageCount: 5,
        sourceId: 'src-1',
        formatLabel: 'DOCX'
      })
    ).toEqual({
      assetType: 'document',
      blobId: 'blob-1',
      filename: 'notes.docx',
      ext: 'docx',
      size: 1234,
      height: 400,
      pageCount: 5,
      sourceId: 'src-1',
      formatLabel: 'DOCX'
    });
  });

  it('formats file sizes cleanly', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(Math.round(14.2 * 1024))).toBe('14.2 KB');
    expect(formatFileSize(Math.round(3.45 * 1024 * 1024))).toBe('3.45 MB');
  });

  it('returns crisp source kind badges', () => {
    expect(getSourceKindBadge('pdf')).toBe('PDF');
    expect(getSourceKindBadge('web')).toBe('网页');
    expect(getSourceKindBadge('docx')).toBe('DOCX');
    expect(getSourceKindBadge('epub')).toBe('EPUB');
    expect(getSourceKindBadge('slides')).toBe('PPTX');
    expect(getSourceKindBadge('spreadsheet')).toBe('表格');
    expect(getSourceKindBadge('spreadsheet', 'sales.csv')).toBe('CSV');
    expect(getSourceKindBadge('html')).toBe('HTML');
    expect(getSourceKindBadge('markdown')).toBe('MD');
    expect(getSourceKindBadge('text')).toBe('文本');
  });

  it('distinguishes JSON Canvas from arbitrary JSON objects', () => {
    expect(isProbableJsonCanvas('{"nodes":[],"edges":[]}')).toBe(true);
    expect(
      isProbableJsonCanvas(
        '{"nodes":[{"id":"n1","type":"text","x":0,"y":0,"width":200,"height":100}]}'
      )
    ).toBe(true);
    expect(isProbableJsonCanvas('{"edges":[]}')).toBe(true);
    expect(isProbableJsonCanvas('{"name":"cure","version":"0.1.0"}')).toBe(false);
    expect(isProbableJsonCanvas('[1, 2, 3]')).toBe(false);
    expect(isProbableJsonCanvas('{bad json')).toBe(false);
  });

  it('decodes UTF-8, UTF-8 BOM, UTF-16LE/BE BOM, and GB18030 Chinese buffers', () => {
    const utf8 = Buffer.from('你好 Cure', 'utf8');
    expect(decodeTextBuffer(utf8)).toBe('你好 Cure');

    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('带BOM文本', 'utf8')]);
    expect(decodeTextBuffer(utf8Bom)).toBe('带BOM文本');

    // UTF-16LE BOM + "测试" (U+6D4B, U+8BD5)
    const utf16Le = new Uint8Array([0xff, 0xfe, 0x4b, 0x6d, 0xd5, 0x8b]);
    expect(decodeTextBuffer(utf16Le)).toBe('测试');

    // UTF-16BE BOM + "测试"
    const utf16Be = new Uint8Array([0xfe, 0xff, 0x6d, 0x4b, 0x8b, 0xd5]);
    expect(decodeTextBuffer(utf16Be)).toBe('测试');

    // GB18030/GBK bytes for "中文测试" (invalid UTF-8 -> falls back to gb18030)
    const gb18030 = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
    expect(decodeTextBuffer(gb18030)).toBe('中文测试');
  });

  it('normalizes external URLs and detects Bilibili/YouTube/Vimeo/direct video embeds', () => {
    expect(normalizeExternalUrl('www.bilibili.com/video/BV1xx411c7mD')).toBe(
      'https://www.bilibili.com/video/BV1xx411c7mD'
    );
    expect(normalizeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeExternalUrl('not a url')).toBeNull();

    expect(parseVideoEmbedUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2')).toMatchObject({
      provider: 'bilibili',
      label: 'Bilibili',
      embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&page=2&autoplay=0&high_quality=1&danmaku=0'
    });
    expect(parseVideoEmbedUrl('https://youtu.be/dQw4w9WgXcQ')).toMatchObject({
      provider: 'youtube',
      label: 'YouTube',
      embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'
    });
    expect(parseVideoEmbedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toMatchObject({
      provider: 'youtube',
      embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'
    });
    expect(parseVideoEmbedUrl('https://vimeo.com/123456789')).toMatchObject({
      provider: 'vimeo',
      embedUrl: 'https://player.vimeo.com/video/123456789'
    });
    expect(parseVideoEmbedUrl('https://cdn.example.com/demo.mp4')).toMatchObject({
      provider: 'direct',
      label: '视频直链'
    });
    expect(parseVideoEmbedUrl('https://example.com/article')).toBeNull();
  });
});

describe('docParser offline parsing', { timeout: 25_000 }, () => {
  it('parses .docx archives via mammoth with heading title and author metadata', async () => {
    const docxBytes = buildMinimalDocx();
    const doc = await parseDocumentBuffer({ buffer: docxBytes, filename: 'draft.docx' });

    expect(doc.sourceKind).toBe('docx');
    expect(doc.formatLabel).toBe('DOCX');
    expect(doc.title).toBe('离线知识库设计笔记');
    expect(doc.author).toBe('林研究员');
    expect(doc.contentHtml).toContain('<h1>离线知识库设计笔记</h1>');
    expect(doc.contentHtml).toContain('English terms');
    expect(doc.contentMd).toContain('离线知识库设计笔记');
    expect(doc.plainText).toContain('DOCX 文档内容');
    expect(doc.excerpt.length).toBeGreaterThan(0);
    expect(doc.excerpt.length).toBeLessThanOrEqual(240);
  });

  it('parses .epub archives with spine order, embedded images, and script stripping', async () => {
    const epubBytes = buildMinimalEpub();
    const doc = await parseDocumentBuffer({ buffer: epubBytes, filename: 'book.epub' });

    expect(doc.sourceKind).toBe('epub');
    expect(doc.formatLabel).toBe('EPUB');
    expect(doc.title).toBe('书案漫谈');
    expect(doc.author).toBe('陈某');
    expect(doc.pageCount).toBe(2);
    expect(doc.contentHtml).toContain('<section class="cure-doc-chapter">');
    expect(doc.contentHtml).toContain('第一段正文内容');
    expect(doc.contentHtml).toContain('<h2>第二章 深入</h2>');
    expect(doc.contentHtml).toContain('data:image/png;base64,');
    expect(doc.contentHtml).not.toContain('<script');
    expect(doc.contentHtml).not.toContain('alert("xss")');
    expect(doc.contentHtml).not.toContain('onclick=');
    expect(doc.plainText).toContain('第二章的正文内容');
  });

  it('parses .pptx archives with slide ordering, XML entity unescaping, and speaker notes', async () => {
    const pptxBytes = buildMinimalPptx();
    const doc = await parseDocumentBuffer({ buffer: pptxBytes, filename: 'review.pptx' });

    expect(doc.sourceKind).toBe('slides');
    expect(doc.formatLabel).toBe('PPTX');
    expect(doc.pageCount).toBe(2);
    expect(doc.contentHtml).toContain('<section class="cure-doc-slide">');
    expect(doc.contentHtml).toContain('<h2>第 1 页</h2>');
    expect(doc.contentHtml).toContain('<h2>第 2 页</h2>');
    expect(doc.contentHtml).toContain('项目复盘 &amp; 规划');
    expect(doc.contentHtml).toContain('<blockquote>备注：记得补充演示数据</blockquote>');
    expect(doc.plainText).toContain('项目复盘 & 规划');
    expect(doc.plainText).toContain('第一页要点：A < B');
    expect(doc.contentMd).toContain('> 备注：记得补充演示数据');
  });

  it('parses .xlsx archives with sharedStrings, multiple sheets, inlineStr, numeric and boolean cells', async () => {
    const xlsxBytes = buildMinimalXlsx();
    const doc = await parseDocumentBuffer({ buffer: xlsxBytes, filename: 'metrics.xlsx' });

    expect(doc.sourceKind).toBe('spreadsheet');
    expect(doc.formatLabel).toBe('XLSX');
    expect(doc.pageCount).toBe(2);
    expect(doc.contentHtml).toContain('<section class="cure-doc-sheet">');
    expect(doc.contentHtml).toContain('<h2>核心指标</h2>');
    expect(doc.contentHtml).toContain('<h2>区域明细</h2>');
    expect(doc.contentHtml).toContain('<td>1280</td>');
    expect(doc.contentHtml).toContain('<td>华东</td>');
    expect(doc.contentHtml).toContain('<td>TRUE</td>');
    expect(doc.contentMd).toContain('| 指标 | 数值 |');
    expect(doc.contentMd).toContain('| 月活 | 1280 |');
  });

  it('parses .csv with RFC 4180 quotes and GB18030 Chinese encoding', async () => {
    // Build GB18030 CSV: 姓名,城市,备注\r\n"张三, ""经理""",北京,"第一行\n第二行"
    const csvBytes = Buffer.concat([
      Buffer.from([0xd0, 0xd5, 0xc3, 0xfb]), // 姓名
      Buffer.from(','),
      Buffer.from([0xb3, 0xc7, 0xca, 0xd0]), // 城市
      Buffer.from(',Note\r\n"Alice, ""Lead""",'),
      Buffer.from([0xb1, 0xb1, 0xbe, 0xa9]), // 北京
      Buffer.from(',"line1\nline2"\r\n')
    ]);

    const doc = await parseDocumentBuffer({ buffer: csvBytes, filename: 'contacts.csv' });
    expect(doc.sourceKind).toBe('spreadsheet');
    expect(doc.formatLabel).toBe('CSV');
    expect(doc.pageCount).toBe(1);
    expect(doc.title).toBe('contacts');
    expect(doc.contentHtml).toContain('<th>姓名</th>');
    expect(doc.contentHtml).toContain('<th>城市</th>');
    expect(doc.contentHtml).toContain('<td>Alice, &quot;Lead&quot;</td>');
    expect(doc.contentHtml).toContain('<td>北京</td>');
    expect(doc.contentMd).toContain('| 姓名 | 城市 | Note |');
  });

  it('parses .rtf with Unicode \\u escapes, hex bytes, and skipped header destinations', async () => {
    // Includes fonttbl + ignorable generator group + positive/negative \u escapes + GB18030 hex + Windows-1252 hex
    const rtfSource =
      '{\\rtf1\\ansi\\ansicpg936\\deff0' +
      '{\\fonttbl{\\f0 SimSun;}{\\f1 Arial;}}' +
      '{\\*\\generator HiddenEngine 1.0;}' +
      'Hello \\u20013?\\u25991? \\u27979?\\u-29739?\\par ' +
      'GBK: \\\'c4\\\'e3\\\'ba\\\'c3 and caf\\\'e9\\par}';

    const doc = await parseDocumentBuffer({
      buffer: Buffer.from(rtfSource, 'latin1'),
      filename: 'memo.rtf'
    });

    expect(doc.sourceKind).toBe('text');
    expect(doc.formatLabel).toBe('RTF');
    expect(doc.pageCount).toBe(1);
    expect(doc.title).toBe('memo');
    expect(doc.plainText).toContain('Hello 中文 测试');
    expect(doc.plainText).toContain('GBK: 你好 and café');
    expect(doc.plainText).not.toContain('SimSun');
    expect(doc.plainText).not.toContain('HiddenEngine');
    expect(doc.contentHtml).toContain('<p>Hello 中文 测试</p>');
  });

  it('parses .html via clipper Readability pipeline', async () => {
    const html = `<!doctype html>
      <html>
        <head><title>离线阅读测试页</title></head>
        <body>
          <article>
            <h1>离线阅读测试页</h1>
            <p>这是一篇本地保存的 HTML 文献，用于验证离线正文抽取、排版清理与 Markdown 转换流程是否完整可靠。</p>
            <p>第二段继续提供足够的正文长度，使 Readability 能够稳定识别主文章区域并剥离冗余脚本。</p>
          </article>
          <script>console.log("strip me");</script>
        </body>
      </html>`;
    const doc = await parseDocumentBuffer({
      buffer: Buffer.from(html, 'utf8'),
      filename: 'saved-page.html'
    });

    expect(doc.sourceKind).toBe('html');
    expect(doc.formatLabel).toBe('HTML');
    expect(doc.title).toBe('离线阅读测试页');
    expect(doc.pageCount).toBe(1);
    expect(doc.contentHtml).toContain('本地保存的 HTML 文献');
    expect(doc.contentHtml).not.toContain('<script');
    expect(doc.contentMd).toContain('离线正文抽取');
  });

  it('parses .md and .txt files safely', async () => {
    const md = '# 研究提纲\n\n- 条目一\n- 条目二\n\n<script>alert(1)</script>\n';
    const mdDoc = await parseDocumentBuffer({
      buffer: Buffer.from(md, 'utf8'),
      filename: 'outline.md'
    });
    expect(mdDoc.sourceKind).toBe('markdown');
    expect(mdDoc.formatLabel).toBe('MD');
    expect(mdDoc.title).toBe('研究提纲');
    expect(mdDoc.contentHtml).toContain('<h1>研究提纲</h1>');
    expect(mdDoc.contentHtml).not.toContain('<script');

    const txt = '第一段文本 <tag>\n换行内容\n\n第二段文本';
    const txtDoc = await parseDocumentBuffer({
      buffer: Buffer.from(txt, 'utf8'),
      filename: 'notes.txt'
    });
    expect(txtDoc.sourceKind).toBe('text');
    expect(txtDoc.formatLabel).toBe('TXT');
    expect(txtDoc.title).toBe('notes');
    expect(txtDoc.contentHtml).toContain('<p>第一段文本 &lt;tag&gt;<br>换行内容</p>');
    expect(txtDoc.contentHtml).toContain('<p>第二段文本</p>');
  });

  it('truncates oversized CSV tables at 500 rows with a Chinese note and parses .tsv & .log', async () => {
    const lines = ['ID,Value'];
    for (let i = 1; i <= 510; i++) {
      lines.push(`${i},row-${i}`);
    }
    const csvDoc = await parseDocumentBuffer({
      buffer: Buffer.from(lines.join('\n'), 'utf8'),
      filename: 'large.csv'
    });
    expect(csvDoc.contentHtml).toContain('仅展示前 500 行');
    expect(csvDoc.contentHtml).not.toContain('row-510');

    const tsvDoc = await parseDocumentBuffer({
      buffer: Buffer.from('键\t值\n版本\t0.1.0\n', 'utf8'),
      filename: 'meta.tsv'
    });
    expect(tsvDoc.formatLabel).toBe('TSV');
    expect(tsvDoc.contentHtml).toContain('<th>键</th>');
    expect(tsvDoc.contentHtml).toContain('<td>0.1.0</td>');

    const logDoc = await parseDocumentBuffer({
      buffer: Buffer.from('[INFO] boot <ok>\n', 'utf8'),
      filename: 'app.log'
    });
    expect(logDoc.formatLabel).toBe('LOG');
    expect(logDoc.contentHtml).toContain('<pre><code>[INFO] boot &lt;ok&gt;</code></pre>');
  });

  it('rejects ZIP bombs exceeding single-entry 16 MiB or total 64 MiB limits', async () => {
    const hugeZeros = new Uint8Array(17 * 1024 * 1024); // compresses tiny, expands > 16 MiB
    const singleBomb = zipSync({ 'ppt/slides/slide1.xml': hugeZeros }, { level: 9 });
    await expect(
      parseDocumentBuffer({ buffer: singleBomb, filename: 'bomb.pptx' })
    ).rejects.toThrow(/16 MiB/);

    const chunk = new Uint8Array(14 * 1024 * 1024); // each <= 16 MiB, 5 * 14 = 70 MiB > 64 MiB
    const totalBomb = zipSync(
      {
        'ppt/slides/slide1.xml': chunk,
        'ppt/slides/slide2.xml': chunk,
        'ppt/slides/slide3.xml': chunk,
        'ppt/slides/slide4.xml': chunk,
        'ppt/slides/slide5.xml': chunk
      },
      { level: 9 }
    );
    await expect(
      parseDocumentBuffer({ buffer: totalBomb, filename: 'total-bomb.pptx' })
    ).rejects.toThrow(/64 MiB/);
  });

  it('handles prototype-key extensions, OOXML self-closing tags, PPTX presentation order, and Western RTF', async () => {
    // 1. Prototype-key extensions must never leak Object.prototype properties
    for (const tricky of ['data.constructor', 'notes.toString', 'x.valueOf']) {
      const cls = classifyFile(tricky);
      expect(cls.assetType).toBe('file');
      expect(cls.mime).toBe('application/octet-stream');
    }

    // 2. Self-closing <t/> in XLSX sharedStrings must not leak XML tags
    const xlsxBytes = zipSync({
      'xl/workbook.xml': new TextEncoder().encode(
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" r:id="rId1"/></sheets></workbook>'
      ),
      'xl/_rels/workbook.xml.rels': new TextEncoder().encode(
        '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
      ),
      'xl/sharedStrings.xml': new TextEncoder().encode(
        '<?xml version="1.0"?><sst><si><r><t/></r><r><t>Hello</t></r></si></sst>'
      ),
      'xl/worksheets/sheet1.xml': new TextEncoder().encode(
        '<?xml version="1.0"?><worksheet><sheetData><row r="1"/><row r="2"><c r="A2" t="s"><v>0</v></c></row></sheetData></worksheet>'
      )
    });
    const parsedXlsx = await parseDocumentBuffer({ buffer: xlsxBytes, filename: 'selfclose.xlsx' });
    expect(parsedXlsx.plainText).toContain('Hello');
    expect(parsedXlsx.plainText).not.toContain('</r>');
    expect(parsedXlsx.plainText).not.toContain('<t>');

    // 3. PPTX self-closing <a:t/> + presentation.xml slide order (slide2 before slide1)
    const pptxBytes = zipSync({
      'ppt/presentation.xml': new TextEncoder().encode(
        '<?xml version="1.0"?><p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>'
      ),
      'ppt/_rels/presentation.xml.rels': new TextEncoder().encode(
        '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>'
      ),
      'ppt/slides/slide1.xml': new TextEncoder().encode(
        '<?xml version="1.0"?><p:sld><a:p><a:r><a:t>SecondInDeck</a:t></a:r></a:p></p:sld>'
      ),
      'ppt/slides/slide2.xml': new TextEncoder().encode(
        '<?xml version="1.0"?><p:sld><a:p/><a:p><a:r><a:t/></a:r><a:r><a:t>FirstInDeck</a:t></a:r></a:p></p:sld>'
      )
    });
    const parsedPptx = await parseDocumentBuffer({ buffer: pptxBytes, filename: 'ordered.pptx' });
    expect(parsedPptx.plainText).not.toContain('</a:r>');
    expect(parsedPptx.plainText.indexOf('FirstInDeck')).toBeLessThan(
      parsedPptx.plainText.indexOf('SecondInDeck')
    );

    // 4. Western RTF (\ansicpg1252) must preserve adjacent Windows-1252 high bytes without GB18030 mojibake
    const westernRtf = Buffer.from("{\\rtf1\\ansi\\ansicpg1252 \\'ab\\'c9tude}", 'ascii');
    const parsedRtf = await parseDocumentBuffer({ buffer: westernRtf, filename: 'western.rtf' });
    expect(parsedRtf.plainText).toContain('«Étude');
  });
});
