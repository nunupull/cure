import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Loader2,
  Send,
  Settings2,
  Sparkles,
  Square,
  X,
  XCircle
} from 'lucide-react';
import { toast } from 'sonner';
import type { AiConfigPayload, AiToolStepLog, LocalBridgeInfo } from '../../../../shared/ipc';
import { desktopApi } from '../../store/api';
import { useUiStore } from '../../store/uiStore';
import { AssistantConfigPanel } from './AssistantConfigPanel';
import { AssistantMessageContent } from './AssistantMessageContent';

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant' | 'error';
  content: string;
  steps?: AiToolStepLog[];
  tokens?: number;
  streaming?: boolean;
}

const QUICK_PROMPTS = [
  '读取当前白板的笔记内容并给出 3 条结构改进建议',
  '检索书摘文献并带 [@citekey, p. 页码] 引用总结核心结论',
  '在当前白板新建一张总结卡片（作为旁注）',
  '列出书摘中的全部 PDF、文档与网页资料'
];

export function AssistantDrawer() {
  const open = useUiStore((s) => s.assistantOpen);
  const setOpen = useUiStore((s) => s.setAssistantOpen);
  const activeDeskId = useUiStore((s) => s.activeDeskId);

  const [config, setConfig] = useState<AiConfigPayload>({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3.5:9b',
    apiKey: '',
    maxSteps: 8,
    maxTotalTokens: 32_000,
    maxWriteOps: 12,
    disableThinking: false
  });
  const [bridge, setBridge] = useState<LocalBridgeInfo>({ running: false });
  const [configLoaded, setConfigLoaded] = useState(false);
  const [showConfig, setShowConfig] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const activeReqRef = useRef<{ requestId: string; assistantTurnId: string } | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      promptInputRef.current?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(raf);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        try {
          prev.focus({ preventScroll: true });
        } catch {
          // ignore
        }
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setConfigLoaded(false);
      return;
    }
    let cancelled = false;
    void desktopApi
      .loadAiConfig()
      .then((cfg) => {
        if (!cancelled) {
          setConfig(cfg);
          setConfigLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) setConfigLoaded(true);
      });
    void desktopApi.getLocalBridgeInfo().then(setBridge).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return desktopApi.onAiStream((ev) => {
      const cur = activeReqRef.current;
      if (!cur || ev.requestId !== cur.requestId) return;
      setTurns((prev) =>
        prev.map((t) => {
          if (t.id !== cur.assistantTurnId) return t;
          if (ev.type === 'delta' && ev.delta) {
            return { ...t, content: t.content + ev.delta };
          }
          if (ev.type === 'step' && ev.step) {
            return { ...t, steps: [...(t.steps ?? []), ev.step] };
          }
          return t;
        })
      );
    });
  }, [open]);

  if (!open) return null;

  const handleSaveConfig = async (): Promise<void> => {
    const { embeddingModel: _preserve, ...chatConfig } = config;
    await desktopApi.saveAiConfig(chatConfig);
    setShowConfig(false);
    toast.success('AI 模型与预算设置已加密保存');
  };

  const handleCancel = async (): Promise<void> => {
    const cur = activeReqRef.current;
    if (!cur) return;
    await desktopApi.cancelAiPrompt(cur.requestId).catch(() => {});
  };

  const handleSend = async (promptText?: string): Promise<void> => {
    const q = (promptText ?? input).trim();
    if (!q || busy || !configLoaded) return;
    setInput('');
    const now = Date.now();
    const requestId = `req-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const assistantTurnId = `a-${now}`;
    const history = turns
      .filter((t): t is ChatTurn & { role: 'user' | 'assistant' } =>
        (t.role === 'user' || t.role === 'assistant') && !t.streaming && Boolean(t.content.trim())
      )
      .map((t) => ({ role: t.role, content: t.content }));

    activeReqRef.current = { requestId, assistantTurnId };
    setTurns((prev) => [
      ...prev,
      { id: `u-${now}`, role: 'user', content: q },
      { id: assistantTurnId, role: 'assistant', content: '', steps: [], streaming: true }
    ]);
    setBusy(true);
    try {
      const res = await desktopApi.runAiPrompt({ requestId, prompt: q, activeDeskId, history });
      setTurns((prev) =>
        prev.map((t) => {
          if (t.id !== assistantTurnId) return t;
          if (res.ok) {
            return {
              id: assistantTurnId,
              role: 'assistant',
              content: res.reply,
              steps: res.steps,
              tokens: res.budget.totalTokens,
              streaming: false
            };
          }
          if (res.aborted && (res.reply || t.content)) {
            return {
              id: assistantTurnId,
              role: 'assistant',
              content: `${res.reply || t.content}\n\n（已停止生成）`,
              steps: res.steps,
              tokens: res.budget.totalTokens,
              streaming: false
            };
          }
          return {
            id: assistantTurnId,
            role: 'error',
            content: res.error || '执行失败',
            steps: res.steps,
            tokens: res.budget.totalTokens,
            streaming: false
          };
        })
      );
    } catch (err) {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === assistantTurnId
            ? {
                id: assistantTurnId,
                role: 'error',
                content: err instanceof Error ? err.message : '调用失败',
                streaming: false
              }
            : t
        )
      );
    } finally {
      activeReqRef.current = null;
      setBusy(false);
    }
  };

  return (
    <aside
      ref={drawerRef}
      role="complementary"
      aria-label="AI 研究助手"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          if (showConfig) setShowConfig(false);
          else setOpen(false);
        }
      }}
      className="cure-no-print absolute top-0 right-0 bottom-0 flex w-80 max-w-[90vw] shrink-0 flex-col border-l border-[var(--hairline)] bg-shell text-[12.5px] shadow-xl xl:static xl:z-auto xl:shadow-none"
      style={{ zIndex: 'var(--z-chrome)' }}
    >
      <div className="flex items-center justify-between border-b border-[var(--hairline)] px-3.5 py-2.5">
        <div className="flex items-center gap-1.5">
          <Sparkles size={14} strokeWidth={1.65} style={{ color: 'var(--accent-seal)' }} />
          <span className="font-semibold text-ink">AI 助手</span>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label="模型与预算设置"
            aria-pressed={showConfig}
            onClick={() => setShowConfig((v) => !v)}
            className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-secondary"
            style={{ color: showConfig ? 'var(--accent-seal)' : undefined }}
          >
            <Settings2 size={14} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            aria-label="关闭 AI 助手"
            onClick={() => setOpen(false)}
            className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-secondary"
          >
            <X size={14} strokeWidth={1.65} />
          </button>
        </div>
      </div>

      {showConfig && (
        <AssistantConfigPanel
          config={config}
          bridge={bridge}
          onChange={setConfig}
          onSave={handleSaveConfig}
        />
      )}

      <div className="flex-1 overflow-y-auto px-3.5 py-3">
        {turns.length === 0 ? (
          <div className="flex flex-col gap-2 py-4">
            <p className="text-[12.5px] leading-relaxed text-ink-secondary">
              支持本机 Ollama / LM Studio 或自有密钥模型，可直接检索当前白板、书摘 PDF 页码与批注，回答中的双链与文献引用均可点击直跳。
            </p>
            <div className="mt-2 flex flex-col gap-1.5">
              {QUICK_PROMPTS.map((qp) => (
                <button
                  key={qp}
                  type="button"
                  onClick={() => void handleSend(qp)}
                  className="cure-wash rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-2.5 py-2 text-left text-[12px] text-ink-secondary hover:text-ink"
                >
                  {qp}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setShowConfig(true)}
              className="mt-2 text-left text-[12px] text-[var(--accent-indigo)] hover:underline"
            >
              配置模型 / 测试连接 / 复制外部 MCP 接入配置 →
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {turns.map((t) => (
              <div
                key={t.id}
                className={`rounded-[var(--radius-sm)] px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap ${
                  t.role === 'user'
                    ? 'ml-6 bg-[var(--accent-seal-soft)] text-ink'
                    : t.role === 'error'
                      ? 'bg-[var(--sem-danger-soft)] text-[var(--sem-danger)]'
                      : 'border border-[var(--hairline)] bg-paper text-ink'
                }`}
              >
                {t.steps && t.steps.length > 0 && (
                  <div className="mb-2 flex flex-col gap-1 border-b border-[var(--hairline)] pb-1.5 text-[12px]">
                    {t.steps.map((st, idx) => (
                      <div key={idx} className="flex items-center gap-1.5 text-ink-secondary">
                        {st.ok ? (
                          <CheckCircle2 size={11} strokeWidth={1.65} style={{ color: 'var(--sem-success)' }} className="shrink-0" />
                        ) : (
                          <XCircle size={11} strokeWidth={1.65} style={{ color: 'var(--sem-danger)' }} className="shrink-0" />
                        )}
                        <code className="truncate font-mono text-[12px] text-ink-secondary">{st.tool}</code>
                        <span className="shrink-0 rounded bg-sunken px-1 text-[12px]">
                          {st.kind === 'write' ? '写' : '读'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div>
                  {t.role === 'assistant' ? (
                    t.content ? (
                      <AssistantMessageContent content={t.content} />
                    ) : t.streaming ? (
                      <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-secondary">
                        <Loader2 size={12} strokeWidth={1.65} className="animate-spin" />
                        正在生成回答…
                      </span>
                    ) : null
                  ) : (
                    t.content
                  )}
                </div>
                {typeof t.tokens === 'number' && t.tokens > 0 && (
                  <div className="cure-tabular mt-1 text-right text-[12px] text-ink-secondary">
                    消耗 {t.tokens} tokens
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="border-t border-[var(--hairline)] p-2.5">
        <div className="flex items-end gap-1.5 rounded-[var(--radius-md)] border border-[var(--hairline-strong)] bg-paper p-1.5">
          <textarea
            ref={promptInputRef}
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={`向 ${config.model} 提问（Enter 发送）…`}
            className="min-w-0 flex-1 resize-none border-none bg-transparent px-1 text-[12.5px] text-ink placeholder:text-ink-muted focus-visible:shadow-none focus-visible:outline-none"
          />
          {busy ? (
            <button
              type="button"
              aria-label="停止生成"
              title="停止生成"
              onClick={() => void handleCancel()}
              className="flex h-7 shrink-0 items-center justify-center gap-1 rounded-[6px] bg-[var(--sem-danger)] px-2 text-[12px] font-medium text-white"
            >
              <Square size={11} strokeWidth={1.65} />
              停止
            </button>
          ) : (
            <button
              type="button"
              aria-label="发送"
              disabled={!input.trim()}
              onClick={() => void handleSend()}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] bg-[var(--accent-seal)] text-[var(--ink-on-seal)] disabled:opacity-40"
            >
              <Send size={13} strokeWidth={1.65} />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
