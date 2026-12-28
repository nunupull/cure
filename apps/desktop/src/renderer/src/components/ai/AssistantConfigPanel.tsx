import { useState } from 'react';
import { Copy, Loader2, Terminal, Wifi } from 'lucide-react';
import { toast } from 'sonner';
import type { AiConfigPayload, AiConnectionTestResult, LocalBridgeInfo } from '../../../../shared/ipc';
import { desktopApi } from '../../store/api';

const PRESETS = [
  { label: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.5-flash' }
];

export interface AssistantConfigPanelProps {
  config: AiConfigPayload;
  bridge: LocalBridgeInfo;
  onChange: (updater: (prev: AiConfigPayload) => AiConfigPayload) => void;
  onSave: () => Promise<void>;
}

export function AssistantConfigPanel({
  config,
  bridge,
  onChange,
  onSave
}: AssistantConfigPanelProps) {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiConnectionTestResult | null>(null);

  const handleTest = async (): Promise<void> => {
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await desktopApi.testAiConnection(config));
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : '连接测试失败'
      });
    } finally {
      setTesting(false);
    }
  };

  const handleCopyMcp = async (): Promise<void> => {
    const cliEntry = bridge.cliMcpPath || 'packages/cli/dist/index.mjs';
    const snippet = JSON.stringify(
      {
        mcpServers: {
          cure: {
            command: 'node',
            args: [cliEntry, 'mcp']
          }
        }
      },
      null,
      2
    );
    await navigator.clipboard.writeText(snippet);
    toast.success('已复制本机 MCP (stdio) 接入配置');
  };

  return (
    <div className="flex flex-col gap-2.5 border-b border-[var(--hairline)] bg-sunken/55 px-3.5 py-3 text-[12px]">
      <div className="flex flex-wrap gap-1">
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => {
              onChange((c) => ({ ...c, baseUrl: p.baseUrl, model: p.model }));
              setTestResult(null);
            }}
            className="cure-wash rounded-full border border-[var(--hairline)] bg-paper px-2 py-0.5 text-[12px] text-ink-secondary"
          >
            {p.label}
          </button>
        ))}
      </div>

      <label className="flex flex-col gap-0.5">
        <span className="text-[12px] text-ink-secondary">Base URL（OpenAI 兼容接口）</span>
        <div className="flex items-center gap-1.5">
          <input
            value={config.baseUrl}
            onChange={(e) => {
              onChange((c) => ({ ...c, baseUrl: e.target.value }));
              setTestResult(null);
            }}
            className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
          />
          <button
            type="button"
            disabled={testing || !config.baseUrl.trim()}
            onClick={() => void handleTest()}
            className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-1 text-[12px] font-medium text-ink disabled:opacity-50"
          >
            {testing ? <Loader2 size={12} strokeWidth={1.65} className="animate-spin" /> : <Wifi size={12} strokeWidth={1.65} />}
            测试连接
          </button>
        </div>
      </label>

      {testResult && (
        <div
          className="cure-tabular rounded-[var(--radius-xs)] px-2.5 py-1.5 text-[12px]"
          style={{
            backgroundColor: testResult.ok ? 'var(--sem-success-soft)' : 'var(--sem-danger-soft)',
            color: testResult.ok ? 'var(--sem-success)' : 'var(--sem-danger)'
          }}
        >
          {testResult.message}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-0.5">
          <span className="text-[12px] text-ink-secondary">模型名称</span>
          <input
            value={config.model}
            onChange={(e) => onChange((c) => ({ ...c, model: e.target.value }))}
            className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
          />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[12px] text-ink-secondary">API Key（本地加密）</span>
          <input
            type="password"
            value={config.apiKey}
            onChange={(e) => onChange((c) => ({ ...c, apiKey: e.target.value }))}
            placeholder="本地模型可留空"
            className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
          />
        </label>
      </div>

      <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-ink">
        <input
          type="checkbox"
          checked={Boolean(config.disableThinking)}
          onChange={(e) => onChange((c) => ({ ...c, disableThinking: e.target.checked }))}
          className="accent-[var(--accent-seal)]"
        />
        <span>关闭深度思考（低延迟直答）</span>
      </label>

      <div className="grid grid-cols-3 gap-1.5 text-[12px]">
        <label className="flex flex-col gap-0.5">
          <span className="text-ink-secondary">步数上限</span>
          <input
            type="number"
            min={1}
            max={30}
            value={config.maxSteps}
            onChange={(e) => onChange((c) => ({ ...c, maxSteps: Number(e.target.value) || 8 }))}
            className="cure-tabular rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-ink"
          />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-ink-secondary">Token 上限</span>
          <input
            type="number"
            min={500}
            step={1000}
            value={config.maxTotalTokens}
            onChange={(e) => onChange((c) => ({ ...c, maxTotalTokens: Number(e.target.value) || 32000 }))}
            className="cure-tabular rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-ink"
          />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-ink-secondary">写入上限</span>
          <input
            type="number"
            min={0}
            max={100}
            value={config.maxWriteOps}
            onChange={(e) => onChange((c) => ({ ...c, maxWriteOps: Number(e.target.value) || 12 }))}
            className="cure-tabular rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-ink"
          />
        </label>
      </div>

      <div className="flex items-center justify-between border-t border-[var(--hairline)] pt-2">
        <span className="cure-tabular flex items-center gap-1 text-[12px] text-ink-secondary">
          <Terminal size={12} strokeWidth={1.65} />
          {bridge.running ? `本地桥接 :${bridge.port}` : '桥接仅桌面端启用'}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopyMcp()}
            className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-0.5 text-[12px] text-ink-secondary"
          >
            <Copy size={11} strokeWidth={1.65} />
            MCP 配置
          </button>
          <button
            type="button"
            onClick={() => void onSave()}
            className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--ink-on-seal)]"
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
