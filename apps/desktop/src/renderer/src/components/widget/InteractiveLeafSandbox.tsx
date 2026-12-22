import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Code2, Play, RotateCcw, Sparkles, X } from 'lucide-react';
import {
  WIDGET_TEMPLATES,
  buildWidgetSrcDoc,
  compileInteractiveWidget,
  resolveDataFieldDag,
  type Leaf,
  type Rect
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';

const THEME_VAR_KEYS = [
  '--surface-canvas',
  '--surface-shell',
  '--surface-paper',
  '--surface-sunken',
  '--surface-elevated',
  '--ink-primary',
  '--ink-secondary',
  '--ink-muted',
  '--ink-faint',
  '--ink-on-seal',
  '--accent-seal',
  '--accent-seal-hover',
  '--accent-seal-soft',
  '--accent-indigo',
  '--accent-indigo-soft',
  '--sem-success',
  '--sem-warning',
  '--sem-danger',
  '--sem-danger-soft',
  '--hairline',
  '--hairline-strong',
  '--wash-subtle',
  '--wash-hover',
  '--font-ui',
  '--font-mono'
];

function readResolvedThemeVars(): { theme: 'light' | 'dark'; vars: Record<string, string> } {
  const root = document.documentElement;
  const theme = root.dataset.theme === 'dark' ? 'dark' : 'light';
  const cs = getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const k of THEME_VAR_KEYS) {
    const v = cs.getPropertyValue(k).trim();
    if (v) vars[k] = v;
  }
  return { theme, vars };
}

export function InteractiveLeafSandbox({
  leaf,
  interactive = true
}: {
  leaf: Leaf;
  interactive?: boolean;
}) {
  const themePref = useUiStore((s) => s.theme);
  const updateWidgetLeaf = useVaultStore((s) => s.updateWidgetLeaf);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const fieldTimerRef = useRef<number | null>(null);
  const pendingDataRef = useRef<Record<string, unknown> | null>(null);
  const lastPongRef = useRef<number>(Date.now());
  const pingSeqRef = useRef<number>(0);

  const [height, setHeight] = useState(148);
  const [controlRects, setControlRects] = useState<Rect[]>([]);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [killed, setKilled] = useState(false);
  const [runNonce, setRunNonce] = useState(0);
  const [editorOpen, setEditorOpen] = useState(false);
  const [codeDraft, setCodeDraft] = useState(leaf.widgetCode);
  const [dataDraft, setDataDraft] = useState(() => JSON.stringify(leaf.widgetData ?? {}, null, 2));

  useEffect(() => {
    setCodeDraft(leaf.widgetCode);
    setDataDraft(JSON.stringify(leaf.widgetData ?? {}, null, 2));
  }, [leaf.id, leaf.widgetCode]);

  const compiled = useMemo(() => compileInteractiveWidget(leaf.widgetCode), [leaf.widgetCode]);
  const dag = useMemo(() => resolveDataFieldDag(leaf.widgetData ?? {}), [leaf.widgetData]);
  const dagErrors = Object.entries(dag.errors);

  const srcDoc = useMemo(() => {
    if (killed || !compiled.ok) return '';
    const { theme, vars } = readResolvedThemeVars();
    return buildWidgetSrcDoc({
      widgetId: leaf.id,
      compiledJs: compiled.compiledJs,
      initialData: leaf.widgetData ?? {},
      resolvedData: dag.values,
      themeVars: vars,
      theme
    });
    // Only rebuild iframe document on code change, explicit restart, or kill recovery
    // (data & theme updates hot-inject via postMessage to avoid resetting live state/timers)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaf.id, compiled, killed, runNonce]);

  // Stage 4 theme hot-injection into sandbox iframe (tracks both store pref & live DOM data-theme)
  useEffect(() => {
    const pushTheme = (): void => {
      const win = iframeRef.current?.contentWindow;
      if (!win || killed || !compiled.ok) return;
      const { theme, vars } = readResolvedThemeVars();
      win.postMessage({ widgetId: leaf.id, type: 'cure:widget:theme', theme, vars }, '*');
    };
    pushTheme();
    const mo = new MutationObserver(() => pushTheme());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, [themePref, leaf.id, killed, compiled.ok]);

  // Hot-inject updated resolved DataField DAG values back into iframe
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || killed || !compiled.ok) return;
    win.postMessage(
      { widgetId: leaf.id, type: 'cure:widget:data', raw: leaf.widgetData ?? {}, resolved: dag.values },
      '*'
    );
  }, [leaf.id, leaf.widgetData, dag.values, killed, compiled.ok]);

  const flushFieldData = useCallback(() => {
    if (!pendingDataRef.current) return;
    const next = pendingDataRef.current;
    pendingDataRef.current = null;
    updateWidgetLeaf(leaf.id, { widgetData: next });
  }, [leaf.id, updateWidgetLeaf]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent): void => {
      if (ev.source !== iframeRef.current?.contentWindow) return;
      const m = ev.data as Record<string, unknown> | null;
      if (!m || m.widgetId !== leaf.id) return;
      if (m.type === 'cure:widget:ready') {
        lastPongRef.current = Date.now();
        setRuntimeError(null);
      } else if (m.type === 'cure:widget:pong') {
        lastPongRef.current = Date.now();
      } else if (m.type === 'cure:widget:error') {
        lastPongRef.current = Date.now();
        setRuntimeError(String(m.message ?? '脚本运行出错'));
      } else if (m.type === 'cure:widget:metrics') {
        const h = Number(m.height);
        if (Number.isFinite(h)) setHeight(Math.max(56, Math.min(520, h)));
        if (Array.isArray(m.controlRects)) {
          setControlRects(m.controlRects as Rect[]);
        }
      } else if (m.type === 'cure:widget:field' && typeof m.key === 'string') {
        const base = pendingDataRef.current ?? { ...(useVaultStore.getState().leaves.get(leaf.id)?.widgetData ?? {}) };
        base[m.key] = m.value;
        pendingDataRef.current = base;
        // Immediately push recalculated DAG values back into iframe so sliders feel 60fps
        const nextDag = resolveDataFieldDag(base);
        iframeRef.current?.contentWindow?.postMessage(
          { widgetId: leaf.id, type: 'cure:widget:data', raw: base, resolved: nextDag.values },
          '*'
        );
        if (fieldTimerRef.current !== null) window.clearTimeout(fieldTimerRef.current);
        fieldTimerRef.current = window.setTimeout(() => {
          fieldTimerRef.current = null;
          flushFieldData();
        }, 250);
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (fieldTimerRef.current !== null) {
        window.clearTimeout(fieldTimerRef.current);
        fieldTimerRef.current = null;
        flushFieldData();
      }
    };
  }, [leaf.id, flushFieldData]);

  // Parent watchdog heartbeat: terminate iframe if main thread hangs > 2.5s
  useEffect(() => {
    if (killed || !compiled.ok || !srcDoc) return;
    lastPongRef.current = Date.now();
    const timer = window.setInterval(() => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      if (Date.now() - lastPongRef.current > 2600) {
        setKilled(true);
        setRuntimeError('交互卡片沙箱超过 2.6 秒未响应（疑似死循环或阻塞），已自动停止，主窗口不受影响。');
        return;
      }
      pingSeqRef.current += 1;
      win.postMessage({ widgetId: leaf.id, type: 'cure:widget:ping', seq: pingSeqRef.current }, '*');
    }, 900);
    return () => window.clearInterval(timer);
  }, [leaf.id, killed, compiled.ok, srcDoc]);

  const handleSaveCode = (): void => {
    let parsedData = leaf.widgetData ?? {};
    try {
      const candidate = JSON.parse(dataDraft || '{}');
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsedData = candidate as Record<string, unknown>;
      }
    } catch {
      setRuntimeError('初始数据 JSON 格式错误，请检查引号与逗号');
      return;
    }
    setKilled(false);
    setRuntimeError(null);
    updateWidgetLeaf(leaf.id, { widgetCode: codeDraft, widgetData: parsedData });
    setRunNonce((n) => n + 1);
    setEditorOpen(false);
  };

  return (
    <div className="relative flex w-full flex-col gap-1.5">
      {/* Compact widget header */}
      <div className="flex items-center justify-between gap-2 text-[12px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles size={12.5} style={{ color: 'var(--accent-seal)' }} className="shrink-0" />
          <span className="truncate font-semibold text-ink">{leaf.title || '未命名交互卡片'}</span>
          <span className="shrink-0 rounded bg-[var(--accent-seal-soft)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--accent-seal)]">
            组件
          </span>
        </div>
        <div
          className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/leaf:opacity-100"
          onPointerDown={(e) => {
            if (e.button === 0) e.stopPropagation();
          }}
        >
          <button
            type="button"
            title="重新运行沙箱"
            aria-label="重新运行交互卡片"
            onClick={(e) => {
              e.stopPropagation();
              setKilled(false);
              setRuntimeError(null);
              setRunNonce((n) => n + 1);
            }}
            className="cure-wash rounded p-1 text-ink-muted"
          >
            <RotateCcw size={12} />
          </button>
          <button
            type="button"
            title="编辑交互卡片源码与数据"
            aria-label="编辑交互卡片源码"
            onClick={(e) => {
              e.stopPropagation();
              setCodeDraft(leaf.widgetCode);
              setDataDraft(JSON.stringify(leaf.widgetData ?? {}, null, 2));
              setEditorOpen(true);
            }}
            className="cure-wash rounded p-1 text-ink-muted"
          >
            <Code2 size={12.5} />
          </button>
        </div>
      </div>

      {/* Sandboxed iframe or compile/killed recovery state */}
      {!compiled.ok ? (
        <div className="rounded-[var(--radius-sm)] bg-[var(--sem-danger-soft)] p-2.5 text-[11.5px] text-[var(--sem-danger)]">
          <div className="mb-1 flex items-center gap-1 font-semibold">
            <AlertTriangle size={12.5} />
            编译失败
          </div>
          <pre className="overflow-x-auto font-mono text-[11px] whitespace-pre-wrap">{compiled.error}</pre>
        </div>
      ) : killed ? (
        <div className="rounded-[var(--radius-sm)] bg-[var(--sem-danger-soft)] p-3 text-[12px] text-[var(--sem-danger)]">
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertTriangle size={13.5} />
            运行超时已自动停止
          </div>
          <p className="mt-1 text-[11.5px]">{runtimeError}</p>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setEditorOpen(true)}
              className="rounded-[var(--radius-xs)] bg-paper px-2.5 py-1 text-[11.5px] font-medium text-ink"
            >
              编辑源码
            </button>
            <button
              type="button"
              onClick={() => {
                setKilled(false);
                setRuntimeError(null);
                setRunNonce((n) => n + 1);
              }}
              className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--ink-on-seal)]"
            >
              重新运行
            </button>
          </div>
        </div>
      ) : (
        <div
          className="relative w-full"
          style={{ height }}
          onPointerDown={(e) => {
            if (e.button !== 0 || !interactive) return;
            // Scanline controlRects pass-through: divide by CSS zoom scale so hit-testing stays
            // pixel-accurate at any canvas zoom level while empty space still lets you drag the card
            const box = e.currentTarget.getBoundingClientRect();
            const scaleX = box.width / Math.max(1, e.currentTarget.offsetWidth);
            const scaleY = box.height / Math.max(1, e.currentTarget.offsetHeight);
            const lx = (e.clientX - box.left) / scaleX;
            const ly = (e.clientY - box.top) / scaleY;
            const hitsControl = controlRects.some(
              (r) => lx >= r.x - 4 && lx <= r.x + r.width + 4 && ly >= r.y - 4 && ly <= r.y + r.height + 4
            );
            if (hitsControl || controlRects.length === 0) {
              e.stopPropagation();
            }
          }}
        >
          <iframe
            key={`${leaf.id}:${runNonce}`}
            ref={iframeRef}
            title={leaf.title || '交互卡片沙箱'}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            className="block h-full w-full border-none bg-transparent"
            style={{ pointerEvents: interactive ? 'auto' : 'none' }}
          />
        </div>
      )}

      {!killed && runtimeError && (
        <div className="rounded bg-[var(--sem-danger-soft)] px-2 py-1 text-[11px] text-[var(--sem-danger)]">
          运行错误：{runtimeError}
        </div>
      )}

      {dagErrors.length > 0 && (
        <div className="rounded bg-[var(--sem-warning-soft)] px-2 py-1 text-[11px] text-[var(--sem-warning)]">
          公式提示：{dagErrors.map(([k, v]) => `${k} (${v})`).join('；')}
        </div>
      )}

      {/* Source & DataField editor modal — portaled to document.body so canvas zoom never scales it */}
      {editorOpen &&
        createPortal(
          <div
            className="fixed inset-0 flex items-center justify-center bg-[var(--surface-scrim)] p-4"
            style={{ zIndex: 'var(--z-modal)' }}
            onPointerDown={(e) => {
              e.stopPropagation();
              if (e.target === e.currentTarget) setEditorOpen(false);
            }}
          >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={`cure-widget-ed-${leaf.id}`}
            className="cure-elevated cure-pop-in flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-[var(--radius-lg)]"
          >
            <div className="flex items-center justify-between border-b border-[var(--hairline)] px-5 py-3">
              <h2 id={`cure-widget-ed-${leaf.id}`} className="text-[14.5px] font-semibold text-ink">
                编辑交互卡片源码 · {leaf.title}
              </h2>
              <button
                type="button"
                aria-label="关闭交互卡片编辑器"
                onClick={() => setEditorOpen(false)}
                className="cure-wash rounded p-1 text-ink-muted"
              >
                <X size={15} />
              </button>
            </div>

            <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-5 text-[12.5px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11.5px] text-ink-muted">套用模板：</span>
                {WIDGET_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => {
                      setCodeDraft(tpl.code);
                      setDataDraft(JSON.stringify(tpl.data, null, 2));
                    }}
                    className="cure-wash rounded-full border border-[var(--hairline)] bg-paper px-2.5 py-0.5 text-[11.5px] text-ink-secondary"
                  >
                    {tpl.title.replace('（交互卡片）', '')}
                  </button>
                ))}
              </div>

              <label className="flex flex-col gap-1">
                <span className="text-[11.5px] text-ink-muted">
                  JSX / TSX（可用 <code>useState</code> / <code>useEffect</code> / <code>useCureField</code> / <code>useCureComputed</code>，零联网隔离沙箱 + 死循环保护）
                </span>
                <textarea
                  rows={13}
                  value={codeDraft}
                  onChange={(e) => setCodeDraft(e.target.value)}
                  spellCheck={false}
                  className="w-full rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-sunken/70 p-3 font-mono text-[12px] leading-relaxed text-ink"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11.5px] text-ink-muted">
                  初始数据 JSON（支持以 <code>=</code> 开头的公式，如 <code>&quot;=round(price * qty, 2)&quot;</code>）
                </span>
                <textarea
                  rows={4}
                  value={dataDraft}
                  onChange={(e) => setDataDraft(e.target.value)}
                  spellCheck={false}
                  className="w-full rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-sunken/70 p-2.5 font-mono text-[12px] text-ink"
                />
              </label>
              {runtimeError && (
                <div className="rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--sem-danger)]">
                  {runtimeError}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[var(--hairline)] px-5 py-3">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="cure-wash rounded-[var(--radius-sm)] px-3.5 py-1.5 text-[12.5px] text-ink-secondary"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSaveCode}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
              >
                <Play size={12.5} />
                编译并运行
              </button>
            </div>
          </div>
        </div>,
          document.body
        )}
    </div>
  );
}
