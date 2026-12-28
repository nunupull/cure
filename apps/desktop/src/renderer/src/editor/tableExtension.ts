import { Node, mergeAttributes, type Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { isProseMirrorViewComposing } from './imeGuard';

export type TableCellAlignment = 'left' | 'center' | 'right' | null;

function parseCellAlignment(el: HTMLElement): TableCellAlignment {
  const raw =
    el.getAttribute('data-align') ??
    el.getAttribute('align') ??
    /text-align:\s*(left|center|right)/i.exec(el.getAttribute('style') ?? '')?.[1] ??
    null;
  const lower = raw?.toLowerCase();
  if (lower === 'left' || lower === 'center' || lower === 'right') return lower;
  return null;
}

interface TableCellLocation {
  pos: number;
  nodeSize: number;
  rowIndex: number;
  colIndex: number;
  align: TableCellAlignment;
}

interface EnclosingTableContext {
  tablePos: number;
  tableSize: number;
  rowCount: number;
  colCount: number;
  cells: TableCellLocation[];
  activeCellIndex: number;
}

function findEnclosingTable(editor: Editor): EnclosingTableContext | null {
  const { selection, doc } = editor.state;
  const { $from } = selection;

  let tableDepth = -1;
  let cellDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    const typeName = $from.node(d).type.name;
    if (cellDepth === -1 && (typeName === 'tableCell' || typeName === 'tableHeader')) {
      cellDepth = d;
    }
    if (typeName === 'table') {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth === -1 || cellDepth === -1) return null;

  const tablePos = $from.before(tableDepth);
  const tableNode = doc.nodeAt(tablePos);
  if (!tableNode) return null;

  const activeCellPos = $from.before(cellDepth);
  const cells: TableCellLocation[] = [];
  let activeCellIndex = -1;
  let rowIndex = 0;
  let maxCols = 0;

  tableNode.forEach((rowNode, rowOffset) => {
    if (rowNode.type.name !== 'tableRow') return;
    const rowStart = tablePos + 1 + rowOffset;
    let colIndex = 0;
    rowNode.forEach((cellNode, cellOffset) => {
      if (cellNode.type.name !== 'tableCell' && cellNode.type.name !== 'tableHeader') return;
      const cellPos = rowStart + 1 + cellOffset;
      if (cellPos === activeCellPos) {
        activeCellIndex = cells.length;
      }
      cells.push({
        pos: cellPos,
        nodeSize: cellNode.nodeSize,
        rowIndex,
        colIndex,
        align: (cellNode.attrs.align as TableCellAlignment) ?? null
      });
      colIndex += 1;
    });
    if (colIndex > maxCols) maxCols = colIndex;
    rowIndex += 1;
  });

  if (activeCellIndex === -1 || maxCols === 0) return null;
  return {
    tablePos,
    tableSize: tableNode.nodeSize,
    rowCount: rowIndex,
    colCount: maxCols,
    cells,
    activeCellIndex
  };
}

function appendRowAndFocusCell(
  editor: Editor,
  ctx: EnclosingTableContext,
  targetColIndex: number
): boolean {
  const { schema, tr } = editor.state;
  const rowType = schema.nodes.tableRow;
  const cellType = schema.nodes.tableCell;
  if (!rowType || !cellType) return false;

  const colAligns: TableCellAlignment[] = Array.from({ length: ctx.colCount }, (_, c) => {
    const header = ctx.cells.find((cell) => cell.rowIndex === 0 && cell.colIndex === c);
    return header?.align ?? null;
  });

  const newCells = colAligns.map((align) => cellType.create({ align }));
  const newRow = rowType.create(null, newCells);
  const insertPos = ctx.tablePos + ctx.tableSize - 1;
  tr.insert(insertPos, newRow);

  const clampedCol = Math.max(0, Math.min(ctx.colCount - 1, targetColIndex));
  let cellInsideOffset = 1; // enter tableRow
  for (let c = 0; c < clampedCol; c++) {
    cellInsideOffset += newCells[c]!.nodeSize;
  }
  const focusPos = insertPos + cellInsideOffset + 1;
  tr.setSelection(TextSelection.create(tr.doc, focusPos));
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

function focusTableCell(editor: Editor, cell: TableCellLocation): boolean {
  const { tr } = editor.state;
  const insideStart = cell.pos + 1;
  const insideEnd = cell.pos + cell.nodeSize - 1;
  tr.setSelection(TextSelection.create(tr.doc, insideStart, insideEnd));
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

export const CureTable = Node.create({
  name: 'table',
  group: 'block',
  content: 'tableRow+',
  isolating: true,

  parseHTML() {
    return [{ tag: 'table' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'table',
      mergeAttributes(HTMLAttributes, { class: 'cure-editor-table' }),
      ['tbody', 0]
    ];
  },

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        if (isProseMirrorViewComposing(this.editor.view)) return false;
        const ctx = findEnclosingTable(this.editor);
        if (!ctx) return false;
        const next = ctx.cells[ctx.activeCellIndex + 1];
        if (next) return focusTableCell(this.editor, next);
        return appendRowAndFocusCell(this.editor, ctx, 0);
      },
      'Shift-Tab': () => {
        if (isProseMirrorViewComposing(this.editor.view)) return false;
        const ctx = findEnclosingTable(this.editor);
        if (!ctx) return false;
        const prev = ctx.cells[ctx.activeCellIndex - 1];
        if (prev) return focusTableCell(this.editor, prev);
        return true;
      },
      Enter: () => {
        if (isProseMirrorViewComposing(this.editor.view)) return false;
        const ctx = findEnclosingTable(this.editor);
        if (!ctx) return false;
        const cur = ctx.cells[ctx.activeCellIndex]!;
        const below = ctx.cells.find(
          (c) => c.rowIndex === cur.rowIndex + 1 && c.colIndex === cur.colIndex
        );
        if (below) return focusTableCell(this.editor, below);
        return appendRowAndFocusCell(this.editor, ctx, cur.colIndex);
      },
      'Mod-Enter': () => {
        if (isProseMirrorViewComposing(this.editor.view)) return false;
        const ctx = findEnclosingTable(this.editor);
        if (!ctx) return false;
        const { schema, tr } = this.editor.state;
        const pType = schema.nodes.paragraph;
        if (!pType) return false;
        const afterTable = ctx.tablePos + ctx.tableSize;
        tr.insert(afterTable, pType.create());
        tr.setSelection(TextSelection.create(tr.doc, afterTable + 1));
        this.editor.view.dispatch(tr.scrollIntoView());
        return true;
      },
      Backspace: () => {
        if (isProseMirrorViewComposing(this.editor.view)) return false;
        const ctx = findEnclosingTable(this.editor);
        if (!ctx || ctx.activeCellIndex !== 0) return false;
        const { selection, doc, schema, tr } = this.editor.state;
        if (!selection.empty) return false;
        const tableNode = doc.nodeAt(ctx.tablePos);
        if (!tableNode || tableNode.textContent.trim().length > 0) return false;
        const pType = schema.nodes.paragraph;
        if (!pType) return false;
        tr.replaceWith(ctx.tablePos, ctx.tablePos + ctx.tableSize, pType.create());
        tr.setSelection(TextSelection.create(tr.doc, ctx.tablePos + 1));
        this.editor.view.dispatch(tr.scrollIntoView());
        return true;
      }
    };
  }
});

export const CureTableRow = Node.create({
  name: 'tableRow',
  content: '(tableHeader | tableCell)+',

  parseHTML() {
    return [{ tag: 'tr' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['tr', mergeAttributes(HTMLAttributes), 0];
  }
});

const sharedCellAttributes = {
  align: {
    default: null as TableCellAlignment,
    parseHTML: (element: HTMLElement) => parseCellAlignment(element),
    renderHTML: (attributes: Record<string, unknown>) => {
      const align = attributes.align as TableCellAlignment;
      if (!align) return {};
      return {
        'data-align': align,
        style: `text-align: ${align}`
      };
    }
  }
};

export const CureTableHeader = Node.create({
  name: 'tableHeader',
  content: 'inline*',
  isolating: true,

  addAttributes() {
    return sharedCellAttributes;
  },

  parseHTML() {
    return [{ tag: 'th' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['th', mergeAttributes(HTMLAttributes), 0];
  }
});

export const CureTableCell = Node.create({
  name: 'tableCell',
  content: 'inline*',
  isolating: true,

  addAttributes() {
    return sharedCellAttributes;
  },

  parseHTML() {
    return [{ tag: 'td' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['td', mergeAttributes(HTMLAttributes), 0];
  }
});

export const CureTableExtensions = [
  CureTable,
  CureTableRow,
  CureTableHeader,
  CureTableCell
];

export function insertDefaultTable(editor: Editor, rows = 3, cols = 3): void {
  const headerCells = Array.from({ length: cols }, (_, idx) => ({
    type: 'tableHeader',
    attrs: { align: null },
    content: [{ type: 'text', text: `列 ${idx + 1}` }]
  }));
  const bodyRows = Array.from({ length: Math.max(1, rows - 1) }, () => ({
    type: 'tableRow',
    content: Array.from({ length: cols }, () => ({
      type: 'tableCell',
      attrs: { align: null }
    }))
  }));

  editor
    .chain()
    .focus()
    .insertContent({
      type: 'table',
      content: [{ type: 'tableRow', content: headerCells }, ...bodyRows]
    })
    .run();
}
