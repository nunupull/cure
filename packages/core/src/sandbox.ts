/**
 * Interactive Leaf ("活笺") sandbox compiler, adaptive infinite-loop guard,
 * safe zero-eval DataField DAG formula evaluator, and isolated `about:srcdoc` HTML builder.
 *
 * Security model (defense in depth):
 * 1. Opaque null-origin iframe: `sandbox="allow-scripts"` (NO `allow-same-origin`, NO `allow-popups`,
 *    NO `allow-top-navigation`, NO `allow-forms`).
 * 2. Strict CSP inside `srcDoc`: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;`
 *    (zero network exfiltration, zero `eval` / `new Function` / `wasm`).
 * 3. Adaptive loop-guard instrumentation: caps total iterations (250k) & wall-clock burst (1.5s).
 * 4. Parent watchdog heartbeat: kills & clears `srcDoc` if the iframe stops responding to `ping`.
 */

import { transform } from 'sucrase';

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
        // Handle `for await (`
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
              // Wrap simple single-statement braceless loop up to next `;` or newline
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

  // Kahn topological evaluation for formula fields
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

/* ---------- 3. Sucrase JSX/TS Compiler & srcDoc Builder ---------- */

export type CompileWidgetResult =
  | { ok: true; compiledJs: string }
  | { ok: false; error: string };

export function compileInteractiveWidget(sourceCode: string): CompileWidgetResult {
  const src = sourceCode.trim();
  if (!src) return { ok: false, error: '活笺代码为空' };
  if (src.length > 64_000) return { ok: false, error: '活笺代码超过 64 KB 上限' };

  // Block dynamic eval/Function before compilation (CSP also enforces no unsafe-eval)
  const stripped = src
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(["'`])(?:\\[\s\S]|(?!\1)[\s\S])*\1/g, '""');
  if (/\b(?:eval|Function)\s*\(/.test(stripped) || /\bimport\s*\(/.test(stripped)) {
    return { ok: false, error: '出于沙箱安全策略，禁止使用 eval / Function / 动态 import' };
  }

  // Normalize `export default function App` / `export default App` into returning `App`
  const normalized = src
    .replace(/export\s+default\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)/, 'function $1')
    .replace(/export\s+default\s+function\s*\(/, 'function App(')
    .replace(/export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;?/, 'const __CureDefault = $1;');

  try {
    const transformed = transform(normalized, {
      transforms: ['typescript', 'jsx'],
      jsxRuntime: 'classic',
      jsxPragma: '__cureH',
      jsxFragmentPragma: '__cureFrag',
      production: true
    });
    const guarded = instrumentInfiniteLoopGuard(transformed.code);
    return { ok: true, compiledJs: guarded };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function buildWidgetSrcDoc(params: {
  widgetId: string;
  compiledJs: string;
  initialData: Record<string, unknown>;
  resolvedData: Record<string, unknown>;
  themeVars: Record<string, string>;
  theme: 'light' | 'dark';
}): string {
  const safeJson = (v: unknown): string => JSON.stringify(v).replace(/</g, '\\u003c').replace(/-->/g, '--\\u003e');
  const cssVars = Object.entries(params.themeVars)
    .map(([k, v]) => `${k}: ${v};`)
    .join('\n      ');
  const safeJs = params.compiledJs.replace(/<\/script>/gi, '<\\/script>');

  return `<!doctype html>
<html data-theme="${params.theme}">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;" />
  <style>
    :root {
      color-scheme: ${params.theme};
      ${cssVars}
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: transparent;
      color: var(--ink-primary, #25211c);
      font-family: var(--font-ui, system-ui, -apple-system, sans-serif);
      font-size: 13.5px;
      line-height: 1.5;
      overflow-x: hidden;
    }
    #app { padding: 2px 0; }
    button {
      font: inherit;
      cursor: pointer;
      border-radius: 6px;
      border: 1px solid var(--hairline-strong, rgba(0,0,0,0.16));
      background: var(--surface-paper, #fff);
      color: var(--ink-primary, #222);
      padding: 5px 10px;
      transition: background-color 120ms ease, transform 80ms ease;
    }
    button:hover { background: var(--wash-hover, rgba(0,0,0,0.06)); }
    button:active { transform: scale(0.98); }
    button.primary {
      background: var(--accent-seal, #a92c2b);
      color: var(--ink-on-seal, #fff);
      border-color: transparent;
    }
    input[type="text"], input[type="number"], select, textarea {
      font: inherit;
      color: var(--ink-primary, #222);
      background: var(--surface-sunken, rgba(0,0,0,0.05));
      border: 1px solid var(--hairline, rgba(0,0,0,0.12));
      border-radius: 6px;
      padding: 4px 8px;
      outline: none;
    }
    input[type="range"] { accent-color: var(--accent-seal, #a92c2b); width: 100%; }
    .row { display: flex; align-items: center; gap: 8px; }
    .col { display: flex; flex-direction: column; gap: 8px; }
    .between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .muted { color: var(--ink-muted, #6e6a64); font-size: 12px; }
    .kpi { font-size: 26px; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
    .card {
      background: var(--surface-sunken, rgba(0,0,0,0.04));
      border: 1px solid var(--hairline, rgba(0,0,0,0.1));
      border-radius: 8px;
      padding: 10px 12px;
    }
    .err {
      color: var(--sem-danger, #ab2134);
      background: var(--sem-danger-soft, rgba(171,33,52,0.1));
      border-radius: 6px;
      padding: 8px 10px;
      font-size: 12px;
      font-family: ui-monospace, monospace;
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <div id="app"></div>
  <script>
  (function () {
    const WIDGET_ID = ${safeJson(params.widgetId)};
    let __fieldRaw = ${safeJson(params.initialData)};
    let __fieldResolved = ${safeJson(params.resolvedData)};
    let __ticks = 0;
    let __burstStart = performance.now();
    const MAX_TICKS = 250000;
    const MAX_MS = 1500;
    function __cureGuard() {
      if (++__ticks > MAX_TICKS) {
        throw new Error('活笺脚本触发死循环保护（超过 ' + MAX_TICKS + ' 次迭代），已自动中止。');
      }
      if ((__ticks & 1023) === 0 && performance.now() - __burstStart > MAX_MS) {
        throw new Error('活笺脚本单次执行超过 ' + MAX_MS + 'ms，已自动中止。');
      }
    }
    window.__cureGuard = __cureGuard;

    function post(msg) {
      try { parent.postMessage(Object.assign({ widgetId: WIDGET_ID }, msg), '*'); } catch {}
    }

    // Tiny synchronous VDOM + hooks runtime
    const __cureFrag = Symbol('frag');
    function __cureH(type, props) {
      const children = [];
      for (let i = 2; i < arguments.length; i++) {
        const c = arguments[i];
        if (Array.isArray(c)) {
          for (const item of c) children.push(item);
        } else {
          children.push(c);
        }
      }
      return { type, props: props || {}, children };
    }
    window.__cureH = __cureH;
    window.__cureFrag = __cureFrag;

    const hooks = [];
    let hookIdx = 0;
    let pendingEffects = [];
    let RootComp = null;
    let scheduled = false;

    function rerender() {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        renderNow();
      });
    }

    function useState(init) {
      const idx = hookIdx++;
      if (!(idx in hooks)) hooks[idx] = typeof init === 'function' ? init() : init;
      const set = (next) => {
        const val = typeof next === 'function' ? next(hooks[idx]) : next;
        if (!Object.is(val, hooks[idx])) {
          hooks[idx] = val;
          rerender();
        }
      };
      return [hooks[idx], set];
    }

    function useRef(init) {
      const idx = hookIdx++;
      if (!(idx in hooks)) hooks[idx] = { current: init };
      return hooks[idx];
    }

    function useMemo(fn, deps) {
      const idx = hookIdx++;
      const prev = hooks[idx];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        hooks[idx] = { value: fn(), deps };
      }
      return hooks[idx].value;
    }

    function useEffect(fn, deps) {
      const idx = hookIdx++;
      const prev = hooks[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        pendingEffects.push({ idx, fn, deps, cleanup: prev && prev.cleanup });
      }
    }

    function useCureField(key, fallback) {
      const val = key in __fieldRaw ? __fieldRaw[key] : fallback;
      const set = (next) => {
        const v = typeof next === 'function' ? next(val) : next;
        __fieldRaw = Object.assign({}, __fieldRaw, { [key]: v });
        if (!(typeof v === 'string' && v.trim().startsWith('='))) {
          __fieldResolved = Object.assign({}, __fieldResolved, { [key]: v });
        }
        post({ type: 'cure:widget:field', key, value: v });
        rerender();
      };
      return [val, set];
    }

    function useCureComputed(key, fallback) {
      return key in __fieldResolved ? __fieldResolved[key] : fallback;
    }

    function mountNode(vnode) {
      if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return document.createTextNode('');
      if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
      if (vnode.type === __cureFrag) {
        const f = document.createDocumentFragment();
        for (const c of vnode.children) f.appendChild(mountNode(c));
        return f;
      }
      if (typeof vnode.type === 'function') {
        return mountNode(vnode.type(Object.assign({}, vnode.props, { children: vnode.children })));
      }
      const el = document.createElement(vnode.type);
      const props = vnode.props || {};
      for (const k of Object.keys(props)) {
        const val = props[k];
        if (val === null || val === undefined || val === false) continue;
        if (k === 'className') el.setAttribute('class', String(val));
        else if (k === 'style' && typeof val === 'object') Object.assign(el.style, val);
        else if (k.startsWith('on') && typeof val === 'function') {
          const ev = k.slice(2).toLowerCase();
          el.addEventListener(ev === 'change' && (vnode.type === 'input' || vnode.type === 'textarea') ? 'input' : ev, (e) => {
            __ticks = 0;
            __burstStart = performance.now();
            try { val(e); } catch (err) { showError(err); }
          });
        } else if (k === 'value' && ('value' in el)) {
          el.value = String(val);
        } else if (k === 'checked' && ('checked' in el)) {
          el.checked = Boolean(val);
        } else {
          el.setAttribute(k, val === true ? '' : String(val));
        }
      }
      for (const c of vnode.children) el.appendChild(mountNode(c));
      return el;
    }

    function showError(err) {
      const msg = err && err.message ? err.message : String(err);
      const root = document.getElementById('app');
      if (root) {
        root.textContent = '';
        const box = document.createElement('div');
        box.className = 'err';
        box.textContent = msg;
        root.appendChild(box);
      }
      post({ type: 'cure:widget:error', message: msg });
      reportMetrics();
    }

    function reportMetrics() {
      const root = document.getElementById('app');
      if (!root) return;
      const height = Math.max(48, Math.ceil(root.getBoundingClientRect().height + 8));
      const controls = root.querySelectorAll('button, input, select, textarea, a, [role="button"], [data-interactive]');
      const rects = [];
      for (const c of controls) {
        const r = c.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          rects.push({ x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) });
        }
      }
      post({ type: 'cure:widget:metrics', height, controlRects: rects });
    }

    function renderNow() {
      if (!RootComp) return;
      __ticks = 0;
      __burstStart = performance.now();
      hookIdx = 0;
      pendingEffects = [];
      // Preserve focused input value/selection across full subtree re-render
      const active = document.activeElement;
      const focusIdx = active && active.tagName && ['INPUT','TEXTAREA','SELECT'].includes(active.tagName)
        ? Array.from(document.querySelectorAll('input,textarea,select')).indexOf(active)
        : -1;
      const selStart = focusIdx >= 0 && 'selectionStart' in active ? active.selectionStart : null;
      const selEnd = focusIdx >= 0 && 'selectionEnd' in active ? active.selectionEnd : null;
      try {
        const tree = RootComp({ data: __fieldRaw, computed: __fieldResolved });
        const dom = mountNode(tree);
        const root = document.getElementById('app');
        if (root) {
          root.textContent = '';
          root.appendChild(dom);
        }
        if (focusIdx >= 0) {
          const nextEl = document.querySelectorAll('input,textarea,select')[focusIdx];
          if (nextEl) {
            nextEl.focus({ preventScroll: true });
            if (selStart !== null && selEnd !== null && nextEl.setSelectionRange && nextEl.type !== 'number' && nextEl.type !== 'range') {
              try { nextEl.setSelectionRange(selStart, selEnd); } catch {}
            }
          }
        }
        for (const eff of pendingEffects) {
          if (typeof eff.cleanup === 'function') {
            try { eff.cleanup(); } catch {}
          }
          const res = eff.fn();
          hooks[eff.idx] = { deps: eff.deps, cleanup: typeof res === 'function' ? res : undefined };
        }
        reportMetrics();
      } catch (err) {
        showError(err);
      }
    }

    window.addEventListener('message', (ev) => {
      const m = ev.data;
      if (!m || typeof m !== 'object' || m.widgetId !== WIDGET_ID) return;
      if (m.type === 'cure:widget:ping') {
        post({ type: 'cure:widget:pong', seq: m.seq });
      } else if (m.type === 'cure:widget:theme' && m.vars) {
        document.documentElement.dataset.theme = m.theme || 'light';
        document.documentElement.style.colorScheme = m.theme || 'light';
        for (const k of Object.keys(m.vars)) {
          document.documentElement.style.setProperty(k, m.vars[k]);
        }
      } else if (m.type === 'cure:widget:data') {
        __fieldRaw = m.raw || {};
        __fieldResolved = m.resolved || {};
        rerender();
      }
    });

    window.onerror = function (msg) { showError(new Error(String(msg))); return true; };

    try {
      const React = { createElement: __cureH, Fragment: __cureFrag, useState, useEffect, useMemo, useRef };
      ${safeJs}
      RootComp = typeof __CureDefault === 'function'
        ? __CureDefault
        : typeof App === 'function'
          ? App
          : null;
      if (!RootComp) throw new Error('请定义并导出名为 App 的组件函数（例如：function App() { return <div>...</div>; }）');
      renderNow();
      post({ type: 'cure:widget:ready' });
    } catch (err) {
      showError(err);
    }
  })();
  </script>
</body>
</html>`;
}

/* ---------- 4. Built-in Interactive Leaf Starter Templates ---------- */

export interface WidgetTemplate {
  id: string;
  title: string;
  description: string;
  code: string;
  data: Record<string, unknown>;
}

export const WIDGET_TEMPLATES: readonly WidgetTemplate[] = [
  {
    id: 'budget-calc',
    title: '预算计算器（活笺）',
    description: '基于 DataField DAG 公式自动重算，数据实时落盘',
    data: { price: 120, qty: 3, total: '=round(price * qty, 2)' },
    code: `function App() {
  const [price, setPrice] = useCureField('price', 120);
  const [qty, setQty] = useCureField('qty', 3);
  const total = useCureComputed('total', 360);

  return (
    <div className="col">
      <div className="between">
        <span className="muted">单价（元）</span>
        <input type="number" value={price} style={{ width: '96px' }}
          onChange={(e) => setPrice(Number(e.target.value) || 0)} />
      </div>
      <div className="col" style={{ gap: '4px' }}>
        <div className="between">
          <span className="muted">数量</span>
          <strong>{qty}</strong>
        </div>
        <input type="range" min="1" max="50" value={qty}
          onChange={(e) => setQty(Number(e.target.value))} />
      </div>
      <div className="card between">
        <span className="muted">合计（=price * qty）</span>
        <span className="kpi">{total}</span>
      </div>
    </div>
  );
}`
  },
  {
    id: 'counter',
    title: '计数与目标进度（活笺）',
    description: '轻量持久化计数器与可视化进度条',
    data: { count: 2, goal: 10 },
    code: `function App() {
  const [count, setCount] = useCureField('count', 0);
  const [goal, setGoal] = useCureField('goal', 10);
  const pct = Math.min(100, Math.round((Number(count) / Math.max(1, Number(goal))) * 100));

  return (
    <div className="col">
      <div className="between">
        <span className="kpi">{count} <span className="muted">/ {goal}</span></span>
        <div className="row">
          <button onClick={() => setCount(Math.max(0, Number(count) - 1))}>-1</button>
          <button className="primary" onClick={() => setCount(Number(count) + 1)}>+1</button>
        </div>
      </div>
      <div style={{ height: '7px', borderRadius: '999px', background: 'var(--wash-hover)', overflow: 'hidden' }}>
        <div style={{ width: pct + '%', height: '100%', background: 'var(--accent-seal)', transition: 'width 180ms ease' }} />
      </div>
      <div className="between muted">
        <span>完成度 {pct}%</span>
        <button style={{ padding: '2px 8px', fontSize: '11px' }} onClick={() => setCount(0)}>归零</button>
      </div>
    </div>
  );
}`
  },
  {
    id: 'pomodoro',
    title: '番茄专注钟（活笺）',
    description: '25 分钟专注计时器，完全离线运行于沙箱',
    data: { minutes: 25 },
    code: `function App() {
  const [minutes] = useCureField('minutes', 25);
  const [left, setLeft] = useState(Number(minutes) * 60);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => {
      setLeft((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [running]);

  const mm = String(Math.floor(left / 60)).padStart(2, '0');
  const ss = String(left % 60).padStart(2, '0');

  return (
    <div className="col" style={{ alignItems: 'center', padding: '6px 0' }}>
      <div className="kpi" style={{ fontSize: '34px' }}>{mm}:{ss}</div>
      <div className="row">
        <button className="primary" onClick={() => setRunning((r) => !r)}>
          {running ? '暂停' : '开始专注'}
        </button>
        <button onClick={() => { setRunning(false); setLeft(Number(minutes) * 60); }}>
          重置
        </button>
      </div>
    </div>
  );
}`
  }
];
