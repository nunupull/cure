import { marked } from 'marked';
import TurndownService from 'turndown';
import { toggleNthTaskCheckbox } from '../utils/taskCheckbox';

export { toggleNthTaskCheckbox };

let cachedTurndown: TurndownService | null = null;

function getTurndown(): TurndownService {
  if (cachedTurndown) return cachedTurndown;
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*'
  });
  td.addRule('strikethrough', {
    filter: ['del', 's'],
    replacement: (content) => `~~${content}~~`
  });
  td.addRule('highlight', {
    filter: 'mark',
    replacement: (content) => `==${content}==`
  });
  td.addRule('taskListItem', {
    filter: (node) =>
      node.nodeName === 'LI' && (node as HTMLElement).getAttribute('data-type') === 'taskItem',
    replacement: (content, node) => {
      const checked = (node as HTMLElement).getAttribute('data-checked') === 'true';
      const cleaned = content.replace(/^\n+|\n+$/g, '').replace(/\n/gm, '\n  ');
      return `- [${checked ? 'x' : ' '}] ${cleaned}\n`;
    }
  });
  cachedTurndown = td;
  return td;
}

export function markdownToHtml(md: string): string {
  if (!md || !md.trim()) return '<p></p>';
  const withMark = md.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
  const raw = marked.parse(withMark, { async: false, gfm: true, breaks: true }) as string;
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

export function htmlToMarkdown(html: string): string {
  if (!html || html === '<p></p>') return '';
  return getTurndown()
    .turndown(html)
    .replace(/\\\[\\\[([^\n[\]]+?)\\\]\\\]/g, '[[$1]]')
    .replace(/(^|[\s(（[【，。；：])\\#([\p{L}\p{N}_/\u4e00-\u9fff])/gu, '$1#$2')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
