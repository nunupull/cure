/**
 * Interactive Leaf ("交互卡片") sandbox compiler, adaptive infinite-loop guard,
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
import {
  instrumentInfiniteLoopGuard,
  resolveDataFieldDag,
  type DataFieldResult
} from './sandbox-data-dag';

export { instrumentInfiniteLoopGuard, resolveDataFieldDag, type DataFieldResult };

/* ---------- Sucrase JSX/TS Compiler & srcDoc Builder ---------- */

export type CompileWidgetResult =
  | { ok: true; compiledJs: string }
  | { ok: false; error: string };

export function compileInteractiveWidget(sourceCode: string): CompileWidgetResult {
  const src = sourceCode.trim();
  if (!src) return { ok: false, error: '交互卡片代码为空' };
  if (src.length > 64_000) return { ok: false, error: '交互卡片代码超过 64 KB 上限' };

  // Block dynamic eval/Function before compilation (CSP also enforces no unsafe-eval)
  const stripped = src
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(["'`])(?:\\[\s\S]|(?!\1)[\s\S])*\1/g, '""');
  if (/\b(?:eval|Function)\s*\(/.test(stripped) || /\bimport\s*\(/.test(stripped)) {
    return { ok: false, error: '出于沙箱安全策略，禁止使用 eval / Function / 动态 import' };
  }

  // Normalize `export default function App` / `export default App` into binding `__CureDefault`
  const normalized = src
    .replace(/export\s+default\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)/, 'const __CureDefault = function $1')
    .replace(/export\s+default\s+function\s*\(/, 'const __CureDefault = function App(')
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
      font-family: ui-monospace, 'Noto Sans CJK SC', 'PingFang SC', 'Microsoft YaHei UI', monospace;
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
        throw new Error('交互卡片脚本触发死循环保护（超过 ' + MAX_TICKS + ' 次迭代），已自动中止。');
      }
      if ((__ticks & 1023) === 0 && performance.now() - __burstStart > MAX_MS) {
        throw new Error('交互卡片脚本单次执行超过 ' + MAX_MS + 'ms，已自动中止。');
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
      let deferredValue;
      let hasDeferredValue = false;
      let deferredChecked;
      let hasDeferredChecked = false;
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
          deferredValue = String(val);
          hasDeferredValue = true;
        } else if (k === 'checked' && ('checked' in el)) {
          deferredChecked = Boolean(val);
          hasDeferredChecked = true;
        } else {
          el.setAttribute(k, val === true ? '' : String(val));
        }
      }
      for (const c of vnode.children) el.appendChild(mountNode(c));
      if (hasDeferredValue) el.value = deferredValue;
      if (hasDeferredChecked) el.checked = deferredChecked;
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
      const measured = Math.max(root.getBoundingClientRect().height, root.scrollHeight);
      if (measured <= 1) return;
      const height = Math.max(48, Math.ceil(measured + 8));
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

    if (typeof ResizeObserver === 'function') {
      const appEl = document.getElementById('app');
      if (appEl) {
        new ResizeObserver(() => reportMetrics()).observe(appEl);
      }
    }
    window.addEventListener('load', () => reportMetrics());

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
        requestAnimationFrame(() => reportMetrics());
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
