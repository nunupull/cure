/**
 * Pure Myers O(ND) line-level revision diff engine shared across Windows Desktop
 * (`leafHistory.ts`) and Android Mobile (`MobileHistorySheet.tsx`).
 */

export type RevisionDiffOp = 'equal' | 'add' | 'remove';

export interface RevisionDiffLine {
  type: RevisionDiffOp;
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

function normalizeNewlines(raw: string): string {
  return String(raw ?? '').replace(/\r\n?/g, '\n');
}

export function diffRevisionLines(oldMd: string, newMd: string): RevisionDiffLine[] {
  const normOld = normalizeNewlines(oldMd);
  const normNew = normalizeNewlines(newMd);
  if (normOld === '' && normNew === '') return [];

  const oldLines = normOld === '' ? [] : normOld.split('\n');
  const newLines = normNew === '' ? [] : normNew.split('\n');

  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) prefixLen += 1;

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefixLen && newEnd > prefixLen && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const middleOps = computeMyersOps(oldLines.slice(prefixLen, oldEnd), newLines.slice(prefixLen, newEnd));
  const result: RevisionDiffLine[] = [];
  let oldNum = 1;
  let newNum = 1;

  for (let i = 0; i < prefixLen; i++) {
    result.push({ type: 'equal', text: oldLines[i]!, oldLineNumber: oldNum++, newLineNumber: newNum++ });
  }
  for (const op of middleOps) {
    if (op.type === 'equal') {
      result.push({ type: 'equal', text: op.text, oldLineNumber: oldNum++, newLineNumber: newNum++ });
    } else if (op.type === 'remove') {
      result.push({ type: 'remove', text: op.text, oldLineNumber: oldNum++, newLineNumber: null });
    } else {
      result.push({ type: 'add', text: op.text, oldLineNumber: null, newLineNumber: newNum++ });
    }
  }
  for (let i = oldEnd; i < oldLines.length; i++) {
    result.push({ type: 'equal', text: oldLines[i]!, oldLineNumber: oldNum++, newLineNumber: newNum++ });
  }
  return result;
}

function computeMyersOps(
  a: readonly string[],
  b: readonly string[]
): Array<{ type: RevisionDiffOp; text: string }> {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ type: 'add', text }));
  if (m === 0) return a.map((text) => ({ type: 'remove', text }));

  const maxD = n + m;
  if (maxD > 4000) {
    return [
      ...a.map((text) => ({ type: 'remove' as const, text })),
      ...b.map((text) => ({ type: 'add' as const, text }))
    ];
  }

  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = maxD;

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD < maxD) break;
  }

  const reversed: Array<{ type: RevisionDiffOp; text: string }> = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const vPrev = trace[d]!;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && vPrev[offset + k - 1]! < vPrev[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = vPrev[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      reversed.push({ type: 'equal', text: a[x]! });
    }
    if (x === prevX) {
      y -= 1;
      reversed.push({ type: 'add', text: b[y]! });
    } else {
      x -= 1;
      reversed.push({ type: 'remove', text: a[x]! });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    reversed.push({ type: 'equal', text: a[x]! });
  }
  return reversed.reverse();
}
