import { marked } from 'marked';
import TurndownService from 'turndown';

marked.setOptions({
  gfm: true,
  breaks: true
});

const turndown = new TurndownService({
  headingStyle: 'atx',
  hr: '---',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*'
});

turndown.addRule('strikethrough', {
  filter: ['del', 's'],
  replacement: (content) => `~~${content}~~`
});

turndown.addRule('highlight', {
  filter: 'mark',
  replacement: (content) => `==${content}==`
});

turndown.addRule('taskListItem', {
  filter: (node) =>
    node.nodeName === 'LI' && (node as HTMLElement).getAttribute('data-type') === 'taskItem',
  replacement: (content, node) => {
    const checked = (node as HTMLElement).getAttribute('data-checked') === 'true';
    const cleaned = content.replace(/^\n+|\n+$/g, '').replace(/\n/gm, '\n  ');
    return `- [${checked ? 'x' : ' '}] ${cleaned}\n`;
  }
});

/**
 * Converts plain-text Cure Markdown into clean HTML for TipTap WYSIWYG editing.
 * Users edit formatted headings, highlights, checklists, and quotes directly
 * without ever seeing or typing Markdown symbols.
 */
export function markdownToHtml(md: string): string {
  if (!md || !md.trim()) return '<p></p>';
  const withMark = md.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
  const raw = marked.parse(withMark, { async: false }) as string;
  return raw
    .replace(/<ul>(\s*<li>\s*<input[^>]*type="checkbox")/g, '<ul data-type="taskList">$1')
    .replace(
      /<li>\s*<input([^>]*)type="checkbox"([^>]*)>\s*/g,
      (_m, a: string, b: string) => {
        const checked = /checked/i.test(a) || /checked/i.test(b);
        return `<li data-type="taskItem" data-checked="${checked}">`;
      }
    );
}

/**
 * Serializes TipTap HTML back to clean, readable plain-text Markdown
 * compatible with Cure Desktop SQLite & local folder mirror.
 */
export function htmlToMarkdown(html: string): string {
  if (!html || html === '<p></p>') return '';
  return turndown
    .turndown(html)
    .replace(/\\\[\\\[([^\n[\]]+?)\\\]\\\]/g, '[[$1]]')
    .replace(/(^|[\s(（[【，。；：])\\#([\p{L}\p{N}_/\u4e00-\u9fff])/gu, '$1#$2')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Toggles the Nth GFM task list checkbox (`- [ ]` <-> `- [x]`) directly in Markdown.
 * Enables single-tap checklist completion right inside the mobile reading stream.
 */
export function toggleNthTaskCheckbox(md: string, targetIndex: number): string {
  let idx = 0;
  return md.replace(/^(\s*[-*+]\s+\[)([ xX])(\])/gm, (full, prefix: string, mark: string, suffix: string) => {
    const match = idx === targetIndex;
    idx += 1;
    if (!match) return full;
    return `${prefix}${mark === ' ' ? 'x' : ' '}${suffix}`;
  });
}
