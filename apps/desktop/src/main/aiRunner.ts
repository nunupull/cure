/**
 * BYOK / local-model OpenAI-compatible AI runner backed by `@cure/core`'s
 * unified `defineOperation` registry and `AgentBudget` hard circuit breaker.
 */

import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import {
  AgentBudget,
  BudgetExceededError,
  CURE_OPERATIONS_MAP,
  invokeOperation,
  operationsToOpenAiTools,
  type OperationAdapter
} from '@cure/core';
import type { AiConfigPayload, AiRunResult, AiToolStepLog } from '../shared/ipc';

export const DEFAULT_AI_CONFIG: AiConfigPayload = {
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'qwen2.5:7b',
  embeddingModel: '',
  apiKey: '',
  maxSteps: 8,
  maxTotalTokens: 32_000,
  maxWriteOps: 12
};

export function loadAiConfigFile(userDataPath: string): AiConfigPayload {
  const file = path.join(userDataPath, 'cure-ai-config.bin');
  if (!fs.existsSync(file)) return { ...DEFAULT_AI_CONFIG };
  try {
    const buf = fs.readFileSync(file);
    const raw = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8');
    const parsed = JSON.parse(raw) as Partial<AiConfigPayload>;
    const rawMaxWriteOps = parsed.maxWriteOps === undefined ? 12 : Number(parsed.maxWriteOps);
    return {
      baseUrl: String(parsed.baseUrl || DEFAULT_AI_CONFIG.baseUrl),
      model: String(parsed.model || DEFAULT_AI_CONFIG.model),
      embeddingModel: String(parsed.embeddingModel ?? '').trim(),
      apiKey: String(parsed.apiKey ?? ''),
      maxSteps: Math.max(1, Math.min(30, Number(parsed.maxSteps) || 8)),
      maxTotalTokens: Math.max(500, Math.min(500_000, Number(parsed.maxTotalTokens) || 32_000)),
      maxWriteOps: Math.max(0, Math.min(100, Number.isFinite(rawMaxWriteOps) ? rawMaxWriteOps : 12))
    };
  } catch {
    return { ...DEFAULT_AI_CONFIG };
  }
}

export function saveAiConfigFile(userDataPath: string, cfg: AiConfigPayload): void {
  const file = path.join(userDataPath, 'cure-ai-config.bin');
  const rawMaxWriteOps = cfg.maxWriteOps === undefined ? 12 : Number(cfg.maxWriteOps);
  const raw = JSON.stringify({
    baseUrl: cfg.baseUrl.trim() || DEFAULT_AI_CONFIG.baseUrl,
    model: cfg.model.trim() || DEFAULT_AI_CONFIG.model,
    embeddingModel: String(cfg.embeddingModel ?? '').trim(),
    apiKey: cfg.apiKey ?? '',
    maxSteps: Math.max(1, Math.min(30, Number(cfg.maxSteps) || 8)),
    maxTotalTokens: Math.max(500, Math.min(500_000, Number(cfg.maxTotalTokens) || 32_000)),
    maxWriteOps: Math.max(0, Math.min(100, Number.isFinite(rawMaxWriteOps) ? rawMaxWriteOps : 12))
  });
  const payload = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(raw) : Buffer.from(raw, 'utf8');
  fs.writeFileSync(file, payload, { mode: 0o600 });
}

interface ChatMsg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
}

function isLocalEndpoint(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

export async function runAiAgent(params: {
  config: AiConfigPayload;
  adapter: OperationAdapter;
  prompt: string;
  activeDeskId: string | null;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
}): Promise<AiRunResult> {
  const { config, adapter, prompt, activeDeskId, history = [] } = params;
  const budget = new AgentBudget({
    maxSteps: config.maxSteps,
    maxTotalTokens: config.maxTotalTokens,
    maxWriteOps: config.maxWriteOps,
    maxDurationMs: 120_000
  });
  const steps: AiToolStepLog[] = [];

  if (!config.apiKey.trim() && !isLocalEndpoint(config.baseUrl)) {
    return {
      ok: false,
      reply: '',
      error: '请先在 AI 助手设置中填写 API Key（若使用本地 Ollama / LM Studio，请将 Base URL 设为 http://127.0.0.1:11434/v1 等本机地址）。',
      steps,
      budget: budget.snapshot()
    };
  }

  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const tools = operationsToOpenAiTools();
  const messages: ChatMsg[] = [
    {
      role: 'system',
      content: [
        '你是 Cure 知识工作台的内置研究与写作助手。Cure 采用「无限白板（二维卡片）⇄ 笔记（连续文档）⇄ 脑图」一体化模型。',
        activeDeskId ? `当前用户正在查看的白板 ID 为：${activeDeskId}。` : '当前未指定活动白板，可先调用 list_desks。',
        '请按需调用工具读写卡片、笔记与交互卡片；创建卡片时会自动标记为 AI 生成。回答请简洁、准确、使用中文。'
      ].join('\n')
    },
    ...history.slice(-8).map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: prompt }
  ];

  try {
    while (true) {
      budget.consumeStep();
      const stepNum = budget.snapshot().steps;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45_000);
      let resp: Response;
      try {
        resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(config.apiKey.trim() ? { Authorization: `Bearer ${config.apiKey.trim()}` } : {})
          },
          body: JSON.stringify({
            model: config.model,
            messages,
            tools,
            tool_choice: 'auto',
            temperature: 0.3
          }),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timer);
      }

      if (!resp.ok) {
        const errText = (await resp.text()).slice(0, 400);
        return {
          ok: false,
          reply: '',
          error: `模型接口返回 HTTP ${resp.status}：${errText}`,
          steps,
          budget: budget.snapshot()
        };
      }

      const data = (await resp.json()) as {
        choices?: Array<{ message?: ChatMsg }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      if (data.usage) {
        budget.recordTokens(data.usage.prompt_tokens ?? 0, data.usage.completion_tokens ?? 0);
      }
      const msg = data.choices?.[0]?.message;
      if (!msg) {
        return { ok: false, reply: '', error: '模型返回了空响应', steps, budget: budget.snapshot() };
      }

      const calls = msg.tool_calls ?? [];
      if (calls.length === 0) {
        return {
          ok: true,
          reply: (msg.content ?? '').trim() || '（模型未返回正文）',
          steps,
          budget: budget.snapshot()
        };
      }

      messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: calls });

      for (const call of calls) {
        const name = call.function.name;
        const op = CURE_OPERATIONS_MAP.get(name);
        let args: unknown = {};
        try {
          args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
        } catch {
          args = {};
        }
        try {
          const result = await invokeOperation(name, args, { actor: 'ai', adapter }, budget);
          // Avoid dumping multi-megabyte screenshot PNG into text context
          const safeResult =
            name === 'capture_desk_screenshot' && result && typeof result === 'object' && 'base64' in result
              ? { available: true, mime: 'image/png', bytes: String((result as { base64?: string }).base64 ?? '').length }
              : result;
          const serialized = JSON.stringify(safeResult);
          steps.push({
            step: stepNum,
            tool: name,
            argsPreview: JSON.stringify(args).slice(0, 120),
            resultPreview: serialized.slice(0, 180),
            kind: op?.kind ?? 'read',
            ok: true
          });
          messages.push({ role: 'tool', tool_call_id: call.id, content: serialized.slice(0, 12_000) });
        } catch (err) {
          if (err instanceof BudgetExceededError) throw err;
          const errMsg = err instanceof Error ? err.message : String(err);
          steps.push({
            step: stepNum,
            tool: name,
            argsPreview: JSON.stringify(args).slice(0, 120),
            resultPreview: errMsg.slice(0, 180),
            kind: op?.kind ?? 'read',
            ok: false
          });
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: errMsg }) });
        }
      }
    }
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      return {
        ok: false,
        reply: '',
        error: err.message,
        steps,
        budget: err.snapshot
      };
    }
    return {
      ok: false,
      reply: '',
      error: err instanceof Error ? err.message : String(err),
      steps,
      budget: budget.snapshot()
    };
  }
}
