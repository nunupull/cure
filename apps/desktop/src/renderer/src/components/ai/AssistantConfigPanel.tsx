import { useState } from 'react';
import { Copy, Loader2, Terminal, Wifi } from 'lucide-react';
import { toast } from 'sonner';
import type { AiConfigPayload, AiConnectionTestResult, LocalBridgeInfo } from '../../../../shared/ipc';
import { desktopApi } from '../../store/api';
import {
  AI_PROVIDER_PRESETS,
  normalizeProviderBaseUrl,
  resolveActiveAiProviderPreset
} from './aiPresets';

export interface AssistantConfigPanelProps {
  config: AiConfigPayload;
  bridge: LocalBridgeInfo;
  onChange: (updater: (prev: AiConfigPayload) => AiConfigPayload) => void;
  onSave: () => Promise<void>;
}

const MODEL_DATALIST_ID = 'cure-ai-model-options';

export function AssistantConfigPanel({
  config,
  bridge,
  onChange,
  onSave
}: AssistantConfigPanelProps) {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiConnectionTestResult | null>(null);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);

  const activePreset = resolveActiveAiProviderPreset(config.baseUrl);
  const candidateModels =
    fetchedModels.length > 0 ? fetchedModels : [...(activePreset?.models ?? [])];
  const visibleModelChips =
    fetchedModels.length > 0 ? fetchedModels.slice(0, 6) : [...(activePreset?.models ?? [])];

  const handleTest = async (): Promise<void> => {
    const normalizedUrl = normalizeProviderBaseUrl(config.baseUrl);
    const nextConfig =
      normalizedUrl && normalizedUrl !== config.baseUrl
        ? { ...config, baseUrl: normalizedUrl }
        : config;
    if (nextConfig.baseUrl !== config.baseUrl) {
      onChange((prev) => ({ ...prev, baseUrl: nextConfig.baseUrl }));
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await desktopApi.testAiConnection(nextConfig);
      setTestResult(res);
      if (res.ok && Array.isArray(res.models) && res.models.length > 0) {
        setFetchedModels(res.models.slice(0, 150));
      }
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
      <div className="flex flex-wrap gap-1" role="group" aria-label="模型服务商预设">
        {AI_PROVIDER_PRESETS.map((p) => {
          const isActive = activePreset?.id === p.id;
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={isActive}
              onClick={() => {
                onChange((c) => ({ ...c, baseUrl: p.baseUrl, model: p.defaultModel }));
                setTestResult(null);
                setFetchedModels([]);
              }}
              className="cure-wash rounded-full border px-2 py-0.5 text-[12px] transition-colors"
              style={{
                backgroundColor: isActive ? 'var(--accent-seal-soft)' : 'var(--surface-paper)',
                borderColor: isActive ? 'var(--accent-seal)' : 'var(--hairline)',
                color: isActive ? 'var(--accent-seal)' : 'var(--ink-secondary)',
                fontWeight: isActive ? 600 : 400
              }}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      <label className="flex flex-col gap-0.5">
        <span className="text-[12px] text-ink-secondary">Base URL（OpenAI 兼容接口）</span>
        <div className="flex items-center gap-1.5">
          <input
            value={config.baseUrl}
            onChange={(e) => {
              onChange((c) => ({ ...c, baseUrl: e.target.value }));
              setTestResult(null);
              setFetchedModels([]);
            }}
            className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
          />
          <button
            type="button"
            disabled={testing || !config.baseUrl.trim()}
            onClick={() => void handleTest()}
            className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-1 text-[12px] font-medium text-ink disabled:opacity-50"
          >
            {testing ? (
              <Loader2 size={12} strokeWidth={1.65} className="animate-spin" />
            ) : (
              <Wifi size={12} strokeWidth={1.65} />
            )}
            测试并拉取模型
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
            list={candidateModels.length > 0 ? MODEL_DATALIST_ID : undefined}
            value={config.model}
            onChange={(e) => onChange((c) => ({ ...c, model: e.target.value }))}
            className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 font-mono text-[12px] text-ink"
          />
          {candidateModels.length > 0 && (
            <datalist id={MODEL_DATALIST_ID}>
              {candidateModels.slice(0, 150).map((modelId) => (
                <option key={modelId} value={modelId} />
              ))}
            </datalist>
          )}
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[12px] text-ink-secondary">API Key（本地加密）</span>
          <input
            type="password"
            value={config.apiKey}
            onChange={(e) => onChange((c) => ({ ...c, apiKey: e.target.value }))}
            placeholder={activePreset?.local ? '本地模型可留空' : '填写服务商密钥'}
            className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
          />
        </label>
      </div>

      {visibleModelChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="候选模型">
          {visibleModelChips.map((modelId) => {
            const selected = config.model.trim() === modelId;
            return (
              <button
                key={modelId}
                type="button"
                aria-pressed={selected}
                onClick={() => onChange((c) => ({ ...c, model: modelId }))}
                className="cure-wash max-w-full truncate rounded-[var(--radius-xs)] border px-1.5 py-0.5 font-mono text-[12px] transition-colors"
                style={{
                  backgroundColor: selected ? 'var(--accent-seal-soft)' : 'var(--surface-paper)',
                  borderColor: selected ? 'var(--accent-seal)' : 'var(--hairline)',
                  color: selected ? 'var(--accent-seal)' : 'var(--ink-secondary)',
                  fontWeight: selected ? 600 : 400
                }}
              >
                {modelId}
              </button>
            );
          })}
        </div>
      )}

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
            <Copy size={12} strokeWidth={1.65} />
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
