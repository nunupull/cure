/**
 * Interactive Leaf loop-guard instrumentation & safe zero-eval DataField DAG formula evaluator.
 * Extracted from `sandbox.ts` to keep every `@cure/core` module compact and focused.
 */

/* ---------- 1. Adaptive Infinite-Loop Guard Instrumentation ---------- */

function skipStringOrComment(code: string, i: number): number {
  const ch = code[i];
  const next = code[i + 1];
  if (ch === '/' && next === '/') {
    const nl = code.indexOf('\n', i + 2);
    return nl === -1 ? code.length : nl + 1;
  }
  if (ch === '/' && next === '*') {
    const end = code.indexOf('*/', i + 2);
    return end === -1 ? code.length : end + 2;
  }
  if (ch === "'" || ch === '"') {
    let j = i + 1;
    while (j < code.length) {
      if (code[j] === '\\') {
        j += 2;
        continue;
      }
      if (code[j] === ch) return j + 1;
      j++;
    }
    return code.length;
  }
  if (ch === '`') {
    let j = i + 1;
    while (j < code.length) {
      if (code[j] === '\\') {
        j += 2;
        continue;
      }
      if (code[j] === '$' && code[j + 1] === '{') {
        j += 2;
        let depth = 1;
        while (j < code.length && depth > 0) {
          const advanced = skipStringOrComment(code, j);
          if (advanced !== j) {
            j = advanced;
            continue;
          }
          if (code[j] === '{') depth++;
          else if (code[j] === '}') depth--;
          j++;
        }
        continue;
      }
      if (code[j] === '`') return j + 1;
      j++;
    }
    return code.length;
  }
  return i;
}

function skipWs(code: string, i: number): number {
  let j = i;
  while (j < code.length) {
    if (/\s/.test(code[j]!)) {
      j++;
      continue;
    }
    if (code[j] === '/' && (code[j + 1] === '/' || code[j + 1] === '*')) {
      j = skipStringOrComment(code, j);
      continue;
    }
    break;
  }
  return j;
}

function findMatchingParen(code: string, openIdx: number): number {
  let depth = 1;
  let j = openIdx + 1;
  while (j < code.length && depth > 0) {
    const adv = skipStringOrComment(code, j);
    if (adv !== j) {
      j = adv;
      continue;
    }
    if (code[j] === '(') depth++;
    else if (code[j] === ')') depth--;
    j++;
  }
  return depth === 0 ? j - 1 : -1;
}

function isIdentChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_$]/.test(ch));
}

export function instrumentInfiniteLoopGuard(code: string, guardCall = '__cureGuard();'): string {
  const insertions: Array<{ pos: number; text: string }> = [];
  let i = 0;
  while (i < code.length) {
    const adv = skipStringOrComment(code, i);
    if (adv !== i) {
      i = adv;
      continue;
    }
    if (!isIdentChar(code[i - 1])) {
      let keyword: 'for' | 'while' | 'do' | null = null;
      if (code.startsWith('for', i) && !isIdentChar(code[i + 3])) keyword = 'for';
      else if (code.startsWith('while', i) && !isIdentChar(code[i + 5])) keyword = 'while';
      else if (code.startsWith('do', i) && !isIdentChar(code[i + 2])) keyword = 'do';

      if (keyword === 'for' || keyword === 'while') {
        let p = skipWs(code, i + keyword.length);
        if (keyword === 'for' && code.startsWith('await', p) && !isIdentChar(code[p + 5])) {
          p = skipWs(code, p + 5);
        }
        if (code[p] === '(') {
          const close = findMatchingParen(code, p);
          if (close !== -1) {
            const bodyStart = skipWs(code, close + 1);
            if (code[bodyStart] === '{') {
              insertions.push({ pos: bodyStart + 1, text: ` ${guardCall} ` });
            } else if (bodyStart < code.length && code[bodyStart] !== ';') {
              let stmtEnd = bodyStart;
              let parenDepth = 0;
              while (stmtEnd < code.length) {
                const a2 = skipStringOrComment(code, stmtEnd);
                if (a2 !== stmtEnd) {
                  stmtEnd = a2;
                  continue;
                }
                const c = code[stmtEnd];
                if (c === '(') parenDepth++;
                else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
                else if ((c === ';' || c === '\n') && parenDepth === 0) {
                  if (c === ';') stmtEnd++;
                  break;
                }
                stmtEnd++;
              }
              insertions.push({ pos: bodyStart, text: `{ ${guardCall} ` });
              insertions.push({ pos: stmtEnd, text: ' }' });
            }
            i = close + 1;
            continue;
          }
        }
      } else if (keyword === 'do') {
        const bodyStart = skipWs(code, i + 2);
        if (code[bodyStart] === '{') {
          insertions.push({ pos: bodyStart + 1, text: ` ${guardCall} ` });
          i = bodyStart + 1;
          continue;
        }
      }
    }
    i++;
  }

  if (insertions.length === 0) return code;
  insertions.sort((a, b) => b.pos - a.pos);
  let out = code;
  for (const ins of insertions) {
    out = out.slice(0, ins.pos) + ins.text + out.slice(ins.pos);
  }
  return out;
}

/* ---------- 2. Safe Zero-Eval DataField DAG Evaluator ---------- */

export interface DataFieldResult {
  values: Record<string, unknown>;
  errors: Record<string, string>;
}

const SAFE_FUNCS: Record<string, (...args: number[]) => number> = {
  min: (...a) => (a.length ? Math.min(...a) : 0),
  max: (...a) => (a.length ? Math.max(...a) : 0),
  abs: (x = 0) => Math.abs(x),
  round: (x = 0, d = 0) => {
    const f = 10 ** Math.max(0, Math.min(8, Math.round(d)));
    return Math.round(x * f) / f;
  },
  floor: (x = 0) => Math.floor(x),
  ceil: (x = 0) => Math.ceil(x),
  sqrt: (x = 0) => Math.sqrt(Math.max(0, x)),
  pow: (a = 0, b = 0) => Math.pow(a, b),
  clamp: (v = 0, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v)),
  sum: (...a) => a.reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0)
};

type Tok =
  | { kind: 'num'; val: number }
  | { kind: 'id'; val: string }
  | { kind: 'op'; val: string };

function tokenizeExpr(expr: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const m = /^[0-9]+(?:\.[0-9]+)?/.exec(expr.slice(i));
      if (!m) throw new Error(`无效数字：${expr.slice(i, i + 8)}`);
      toks.push({ kind: 'num', val: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_\u4e00-\u9fff]/.test(ch)) {
      const m = /^[A-Za-z0-9_\u4e00-\u9fff]+/.exec(expr.slice(i))!;
      toks.push({ kind: 'id', val: m[0] });
      i += m[0].length;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '==' || two === '!=') {
      toks.push({ kind: 'op', val: two });
      i += 2;
      continue;
    }
    if ('+-*/%(),<>?:'.includes(ch)) {
      toks.push({ kind: 'op', val: ch });
      i++;
      continue;
    }
    throw new Error(`不支持的运算符：${ch}`);
  }
  return toks;
}

function evalFormula(expr: string, env: Record<string, unknown>, deps?: Set<string>): number {
  const toks = tokenizeExpr(expr);
  let pos = 0;
  const peek = (): Tok | undefined => toks[pos];
  const take = (): Tok => toks[pos++]!;

  const parseTernary = (): number => {
    const cond = parseCompare();
    if (peek()?.kind === 'op' && peek()?.val === '?') {
      take();
      const t = parseTernary();
      const colon = take();
      if (!colon || colon.kind !== 'op' || colon.val !== ':') throw new Error('三元表达式缺少 :');
      const f = parseTernary();
      return cond ? t : f;
    }
    return cond;
  };

  const parseCompare = (): number => {
    let left = parseAdd();
    while (peek()?.kind === 'op' && ['<', '<=', '>', '>=', '==', '!='].includes(String(peek()!.val))) {
      const op = String(take().val);
      const right = parseAdd();
      if (op === '<') left = left < right ? 1 : 0;
      else if (op === '<=') left = left <= right ? 1 : 0;
      else if (op === '>') left = left > right ? 1 : 0;
      else if (op === '>=') left = left >= right ? 1 : 0;
      else if (op === '==') left = left === right ? 1 : 0;
      else left = left !== right ? 1 : 0;
    }
    return left;
  };

  const parseAdd = (): number => {
    let left = parseMul();
    while (peek()?.kind === 'op' && (peek()!.val === '+' || peek()!.val === '-')) {
      const op = String(take().val);
      const right = parseMul();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  const parseMul = (): number => {
    let left = parseUnary();
    while (peek()?.kind === 'op' && (peek()!.val === '*' || peek()!.val === '/' || peek()!.val === '%')) {
      const op = String(take().val);
      const right = parseUnary();
      if (op === '*') left *= right;
      else if (op === '/') left = right === 0 ? 0 : left / right;
      else left = right === 0 ? 0 : left % right;
    }
    return left;
  };

  const parseUnary = (): number => {
    if (peek()?.kind === 'op' && peek()!.val === '-') {
      take();
      return -parseUnary();
    }
    if (peek()?.kind === 'op' && peek()!.val === '+') {
      take();
      return parseUnary();
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tok = peek();
    if (!tok) throw new Error('表达式意外结束');
    if (tok.kind === 'num') {
      take();
      return tok.val;
    }
    if (tok.kind === 'op' && tok.val === '(') {
      take();
      const v = parseTernary();
      const close = take();
      if (!close || close.kind !== 'op' || close.val !== ')') throw new Error('缺少右括号 )');
      return v;
    }
    if (tok.kind === 'id') {
      take();
      if (tok.val === 'true') return 1;
      if (tok.val === 'false') return 0;
      if (tok.val === 'PI') return Math.PI;
      if (peek()?.kind === 'op' && peek()!.val === '(') {
        take();
        const fn = SAFE_FUNCS[tok.val.toLowerCase()];
        if (!fn) throw new Error(`不支持的函数：${tok.val}`);
        const args: number[] = [];
        if (!(peek()?.kind === 'op' && peek()!.val === ')')) {
          while (true) {
            args.push(parseTernary());
            if (peek()?.kind === 'op' && peek()!.val === ',') {
              take();
              continue;
            }
            break;
          }
        }
        const close = take();
        if (!close || close.kind !== 'op' || close.val !== ')') throw new Error(`函数 ${tok.val} 缺少右括号`);
        return fn(...args);
      }
      deps?.add(tok.val);
      const raw = env[tok.val];
      if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
      if (typeof raw === 'boolean') return raw ? 1 : 0;
      if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
      return 0;
    }
    throw new Error(`意外符号：${String(tok.val)}`);
  };

  const result = parseTernary();
  if (pos !== toks.length) throw new Error('表达式末尾存在多余符号');
  return result;
}

export function resolveDataFieldDag(fields: Record<string, unknown>): DataFieldResult {
  const values: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const formulas = new Map<string, { expr: string; deps: Set<string> }>();

  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === 'string' && v.trim().startsWith('=')) {
      const expr = v.trim().slice(1).trim();
      const deps = new Set<string>();
      try {
        evalFormula(expr, {}, deps);
        formulas.set(k, { expr, deps });
      } catch (err) {
        errors[k] = err instanceof Error ? err.message : '公式语法错误';
        values[k] = 0;
      }
    } else {
      values[k] = v;
    }
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [k, { deps }] of formulas) {
    let deg = 0;
    for (const d of deps) {
      if (formulas.has(d)) {
        deg++;
        const arr = dependents.get(d) ?? [];
        arr.push(k);
        dependents.set(d, arr);
      }
    }
    inDegree.set(k, deg);
  }

  const queue: string[] = [];
  for (const [k, deg] of inDegree) if (deg === 0) queue.push(k);

  const visited = new Set<string>();
  while (queue.length > 0) {
    const k = queue.shift()!;
    visited.add(k);
    const f = formulas.get(k)!;
    try {
      values[k] = evalFormula(f.expr, values);
    } catch (err) {
      errors[k] = err instanceof Error ? err.message : '计算失败';
      values[k] = 0;
    }
    for (const dep of dependents.get(k) ?? []) {
      const next = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, next);
      if (next === 0) queue.push(dep);
    }
  }

  for (const k of formulas.keys()) {
    if (!visited.has(k)) {
      errors[k] = '检测到公式循环引用';
      values[k] = 0;
    }
  }

  return { values, errors };
}
