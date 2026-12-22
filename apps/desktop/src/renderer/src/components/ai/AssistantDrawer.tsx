import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Loader2,
  Send,
  Settings2,
  Sparkles,
  Terminal,
  X,
  XCircle
} from 'lucide-react';
import { toast } from 'sonner';
import type { AiConfigPayload, AiToolStepLog, LocalBridgeInfo } from '../../../../shared/ipc';
import { desktopApi } from '../../store/api';
import { useUiStore } from '../../store/uiStore';

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant' | 'error';
  content: string;
  steps?: AiToolStepLog[];
  tokens?: number;
}

const PRESETS = [
  { label: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.5-flash' }
];

const QUICK_PROMPTS = [
  '读取当前白板的笔记内容并给出 3 条结构改进建议',
  '在当前白板新建一张总结卡片（作为旁注）',
  '为当前白板生成一张「学习进度条」交互卡片',
  '列出书摘中的全部 PDF、文档与网页资料'
];

export function AssistantDrawer() {
  const open = useUiStore((s) => s.assistantOpen);
  const setOpen = useUiStore((s) => s.setAssistantOpen);
  const activeDeskId = useUiStore((s) => s.activeDeskId);

  const [config, setConfig] = useState<AiConfigPayload>({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    apiKey: '',
    maxSteps: 8,
    maxTotalTokens: 32_000,
    maxWriteOps: 12
  });
  const [bridge, setBridge] = useState<LocalBridgeInfo>({ running: false });
  const [configLoaded, setConfigLoaded] = useState(false);
  const [showConfig, setShowConfig] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [turns, setTurns] = useState<ChatTurn[]>([]);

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

  if (!open) return null;

  const handleSaveConfig = async (): Promise<void> => {
    const { embeddingModel: _preserve, ...chatConfig } = config;
    await desktopApi.saveAiConfig(chatConfig);
    setShowConfig(false);
    toast.success('AI 模型与预算设置已加密保存');
  };

  const handleSend = async (promptText?: string): Promise<void> => {
    const q = (promptText ?? input).trim();
    if (!q || busy || !configLoaded) return;
    setInput('');
    const userTurn: ChatTurn = { id: `u-${Date.now()}`, role: 'user', content: q };
    setTurns((prev) => [...prev, userTurn]);
    setBusy(true);
    try {
      const history = turns
        .filter((t): t is ChatTurn & { role: 'user' | 'assistant' } => t.role === 'user' || t.role === 'assistant')
        .map((t) => ({ role: t.role, content: t.content }));
      const res = await desktopApi.runAiPrompt({ prompt: q, activeDeskId, history });
      if (res.ok) {
        setTurns((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            content: res.reply,
            steps: res.steps,
            tokens: res.budget.totalTokens
          }
        ]);
      } else {
        setTurns((prev) => [
          ...prev,
          {
            id: `e-${Date.now()}`,
            role: 'error',
            content: res.error || '执行失败',
            steps: res.steps,
            tokens: res.budget.totalTokens
          }
        ]);
      }
    } catch (err) {
      setTurns((prev) => [
        ...prev,
        { id: `e-${Date.now()}`, role: 'error', content: err instanceof Error ? err.message : '调用失败' }
      ]);
    } finally {
      setBusy(false);
    }
  };

  const copyMcpConfig = async (): Promise<void> => {
    const snippet = JSON.stringify(
      {
        mcpServers: {
          cure: {
            command: 'node',
            args: ['/path/to/cure/packages/cli/dist/index.mjs', 'mcp']
          }
        }
      },
      null,
      2
    );
    await navigator.clipboard.writeText(snippet);
    toast.success('已复制 MCP (stdio) 配置片段');
  };

  return (
    <aside
      role="complementary"
      aria-label="AI 研究助手"
      className="cure-no-print absolute top-0 right-0 bottom-0 flex w-80 max-w-[90vw] shrink-0 flex-col border-l border-[var(--hairline)] bg-shell text-[12.5px] shadow-xl xl:static xl:z-auto xl:shadow-none"
      style={{ zIndex: 'var(--z-chrome)' }}
    >
      <div className="flex items-center justify-between border-b border-[var(--hairline)] px-3.5 py-2.5">
        <div className="flex items-center gap-1.5">
          <Sparkles size={14} style={{ color: 'var(--accent-seal)' }} />
          <span className="font-semibold text-ink">AI 助手</span>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label="模型与预算设置"
            aria-pressed={showConfig}
            onClick={() => setShowConfig((v) => !v)}
            className="cure-wash rounded p-1 text-ink-muted"
            style={{ color: showConfig ? 'var(--accent-seal)' : undefined }}
          >
            <Settings2 size={14} />
          </button>
          <button
            type="button"
            aria-label="关闭 AI 助手"
            onClick={() => setOpen(false)}
            className="cure-wash rounded p-1 text-ink-muted"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Collapsible model + hard budget + MCP bridge settings */}
      {showConfig && (
        <div className="flex flex-col gap-2.5 border-b border-[var(--hairline)] bg-sunken/55 px-3.5 py-3 text-[12px]">
          <div className="flex flex-wrap gap-1">
            {PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => setConfig((c) => ({ ...c, baseUrl: p.baseUrl, model: p.model }))}
                className="cure-wash rounded-full border border-[var(--hairline)] bg-paper px-2 py-0.5 text-[11px] text-ink-secondary"
              >
                {p.label}
              </button>
            ))}
          </div>
          <label className="flex flex-col gap-0.5">
            <span className="text-[11px] text-ink-muted">Base URL（OpenAI 兼容）</span>
            <input
              value={config.baseUrl}
              onChange={(e) => setConfig((c) => ({ ...c, baseUrl: e.target.value }))}
              className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-0.5">
              <span className="text-[11px] text-ink-muted">模型名称</span>
              <input
                value={config.model}
                onChange={(e) => setConfig((c) => ({ ...c, model: e.target.value }))}
                className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[11px] text-ink-muted">API Key（本地加密）</span>
              <input
                type="password"
                value={config.apiKey}
                onChange={(e) => setConfig((c) => ({ ...c, apiKey: e.target.value }))}
                placeholder="本地模型可留空"
                className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
              />
            </label>
          </div>
          <div className="grid grid-cols-3 gap-1.5 text-[11px]">
            <label className="flex flex-col gap-0.5">
              <span className="text-ink-muted">步数上限</span>
              <input
                type="number"
                min={1}
                max={30}
                value={config.maxSteps}
                onChange={(e) => setConfig((c) => ({ ...c, maxSteps: Number(e.target.value) || 8 }))}
                className="cure-tabular rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-ink"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-ink-muted">Token 上限</span>
              <input
                type="number"
                min={500}
                step={1000}
                value={config.maxTotalTokens}
                onChange={(e) => setConfig((c) => ({ ...c, maxTotalTokens: Number(e.target.value) || 32000 }))}
                className="cure-tabular rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-ink"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-ink-muted">写入上限</span>
              <input
                type="number"
                min={0}
                max={100}
                value={config.maxWriteOps}
                onChange={(e) => setConfig((c) => ({ ...c, maxWriteOps: Number(e.target.value) || 12 }))}
                className="cure-tabular rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-ink"
              />
            </label>
          </div>

          <div className="flex items-center justify-between border-t border-[var(--hairline)] pt-2">
            <span className="flex items-center gap-1 text-[11px] text-ink-muted">
              <Terminal size={11.5} />
              {bridge.running ? `本地桥接 :${bridge.port}` : '桥接仅桌面端启用'}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void copyMcpConfig()}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-0.5 text-[11px] text-ink-secondary"
              >
                <Copy size={10.5} />
                MCP 配置
              </button>
              <button
                type="button"
                onClick={() => void handleSaveConfig()}
                className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ink-on-seal)]"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Message stream */}
      <div className="flex-1 overflow-y-auto px-3.5 py-3">
        {turns.length === 0 ? (
          <div className="flex flex-col gap-2 py-4">
            <p className="text-[12px] leading-relaxed text-ink-muted">
              支持自定义 API Key 或本机 Ollama / LM Studio，可直接读取和整理当前白板与笔记，超出预算自动停止，新建卡片会自动标注「AI」。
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
              className="mt-2 text-left text-[11.5px] text-[var(--accent-indigo)] hover:underline"
            >
              配置模型 / 复制外部 MCP 接入配置 →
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
                  <div className="mb-2 flex flex-col gap-1 border-b border-[var(--hairline)] pb-1.5 text-[11px]">
                    {t.steps.map((st, idx) => (
                      <div key={idx} className="flex items-center gap-1.5 text-ink-muted">
                        {st.ok ? (
                          <CheckCircle2 size={11} style={{ color: 'var(--sem-success)' }} className="shrink-0" />
                        ) : (
                          <XCircle size={11} style={{ color: 'var(--sem-danger)' }} className="shrink-0" />
                        )}
                        <code className="truncate font-mono text-[10.5px] text-ink-secondary">{st.tool}</code>
                        <span className="shrink-0 rounded bg-sunken px-1 text-[9.5px]">
                          {st.kind === 'write' ? '写' : '读'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div>{t.content}</div>
                {typeof t.tokens === 'number' && t.tokens > 0 && (
                  <div className="cure-tabular mt-1 text-right text-[10px] text-ink-faint">
                    消耗 {t.tokens} tokens
                  </div>
                )}
              </div>
            ))}
            {busy && (
              <div className="flex items-center gap-1.5 px-1 text-[12px] text-ink-muted">
                <Loader2 size={13} className="animate-spin" />
                正在调用模型与工具…
              </div>
            )}
          </div>
        )}
      </div>

      {/* Input box */}
      <div className="border-t border-[var(--hairline)] p-2.5">
        <div className="flex items-end gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper p-1.5">
          <textarea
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
            className="min-w-0 flex-1 resize-none border-none bg-transparent px-1 text-[12.5px] text-ink placeholder:text-ink-faint focus-visible:shadow-none focus-visible:outline-none"
          />
          <button
            type="button"
            aria-label="发送"
            disabled={busy || !input.trim()}
            onClick={() => void handleSend()}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] bg-[var(--accent-seal)] text-[var(--ink-on-seal)] disabled:opacity-40"
          >
            <Send size={13} />
          </button>
        </div>
      </div>
    </aside>
  );
}
