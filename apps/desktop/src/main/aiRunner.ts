/**
 * BYOK / local-model OpenAI-compatible AI runner backed by `@cure/core`'s
 * unified `defineOperation` registry, `localBridge` literature tools,
 * static Prefix-Cache system prompt, SSE token streaming, and `AgentBudget`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { AgentBudget, BudgetExceededError } from '@cure/core';
import {
  getExtendedOpenAiTools,
  getExtendedOperationKind,
  invokeExtendedOperation,
  type ExtendedMainOperationAdapter
} from './localBridge';
import type {
  AiConfigPayload,
  AiConnectionTestResult,
  AiRunResult,
  AiStreamEventPayload,
  AiToolStepLog
} from '../shared/ipc';

export const DEFAULT_AI_CONFIG: AiConfigPayload = {
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'qwen3.5:9b',
  embeddingModel: '',
  apiKey: '',
  maxSteps: 8,
  maxTotalTokens: 32_000,
  maxWriteOps: 12,
  disableThinking: false
};

const LEGACY_UNCONFIGURED_MODEL_UPGRADES: Record<string, string> = {
  'qwen2.5:7b': 'qwen3.5:9b',
  'gpt-4o-mini': 'gpt-6-luna',
  'google/gemini-2.5-flash': 'google/gemini-4-neon'
};

export function normalizeAiEndpointBase(rawBaseUrl: string): string {
  const trimmed = String(rawBaseUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '');
  if (/^https?:\/\/generativelanguage\.googleapis\.com\/v1(?:beta|alpha)$/i.test(trimmed)) {
    return `${trimmed}/openai`;
  }
  return trimmed;
}

export function buildAiRequestHeaders(
  baseUrl: string,
  apiKey: string,
  jsonContentType = false
): Record<string, string> {
  const key = String(apiKey ?? '').trim();
  const headers: Record<string, string> = {};
  if (jsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  if (baseUrl.toLowerCase().includes('api.anthropic.com')) {
    headers['anthropic-version'] = '2023-06-01';
    if (key) {
      headers['x-api-key'] = key;
    }
  }
  return headers;
}

/**
 * 100% static, byte-stable system prompt across all desks, turns, and sessions
 * to maximize server-side KV Prefix Cache hit rates (`ENGINEERING_CONSTITUTION.md` §3.2).
 */
export const STATIC_CURE_AI_SYSTEM_PROMPT = [
  '你是 Cure 知识工作台的内置研究与写作助手。Cure 采用「无限白板（二维卡片）⇄ 笔记（连续文档）⇄ 脑图 ⇄ 书摘文献库」一体化模型。',
  '请按需调用工具检索和读写白板卡片（search_leaves / get_leaf / read_manuscript / create_leaf / update_leaf）以及书摘文献与批注（list_sources / search_sources / get_source_annotations）。',
  '引用文库中的既有卡片时请使用 [[卡片标题]] 双链语法；引用书摘中的 PDF 或学术文献时请标注 [@citekey, p. 页码]（若无页码则写 [@citekey]），确保每一处事实均有据可查。',
  '由你创建的卡片会自动标记为 AI 生成。回答请简洁、准确、使用中文。'
].join('\n');

export function loadAiConfigFile(userDataPath: string): AiConfigPayload {
  const file = path.join(userDataPath, 'cure-ai-config.bin');
  if (!fs.existsSync(file)) return { ...DEFAULT_AI_CONFIG };
  try {
    const buf = fs.readFileSync(file);
    const canEncrypt = Boolean(
      safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()
    );
    const raw = canEncrypt ? safeStorage.decryptString(buf) : buf.toString('utf8');
    const parsed = JSON.parse(raw) as Partial<AiConfigPayload>;
    const rawMaxWriteOps = parsed.maxWriteOps === undefined ? 12 : Number(parsed.maxWriteOps);
    const apiKey = String(parsed.apiKey ?? '');
    const rawModel = String(parsed.model || DEFAULT_AI_CONFIG.model).trim();
    const model =
      !apiKey.trim() && LEGACY_UNCONFIGURED_MODEL_UPGRADES[rawModel]
        ? LEGACY_UNCONFIGURED_MODEL_UPGRADES[rawModel]!
        : rawModel || DEFAULT_AI_CONFIG.model;
    return {
      baseUrl: normalizeAiEndpointBase(String(parsed.baseUrl || DEFAULT_AI_CONFIG.baseUrl)) || DEFAULT_AI_CONFIG.baseUrl,
      model,
      embeddingModel: String(parsed.embeddingModel ?? '').trim(),
      apiKey,
      maxSteps: Math.max(1, Math.min(30, Number(parsed.maxSteps) || 8)),
      maxTotalTokens: Math.max(500, Math.min(500_000, Number(parsed.maxTotalTokens) || 32_000)),
      maxWriteOps: Math.max(0, Math.min(100, Number.isFinite(rawMaxWriteOps) ? rawMaxWriteOps : 12)),
      disableThinking: Boolean(parsed.disableThinking)
    };
  } catch {
    return { ...DEFAULT_AI_CONFIG };
  }
}

export function saveAiConfigFile(userDataPath: string, cfg: AiConfigPayload): void {
  const file = path.join(userDataPath, 'cure-ai-config.bin');
  const rawMaxWriteOps = cfg.maxWriteOps === undefined ? 12 : Number(cfg.maxWriteOps);
  const raw = JSON.stringify({
    baseUrl: normalizeAiEndpointBase(cfg.baseUrl) || DEFAULT_AI_CONFIG.baseUrl,
    model: cfg.model.trim() || DEFAULT_AI_CONFIG.model,
    embeddingModel: String(cfg.embeddingModel ?? '').trim(),
    apiKey: cfg.apiKey ?? '',
    maxSteps: Math.max(1, Math.min(30, Number(cfg.maxSteps) || 8)),
    maxTotalTokens: Math.max(500, Math.min(500_000, Number(cfg.maxTotalTokens) || 32_000)),
    maxWriteOps: Math.max(0, Math.min(100, Number.isFinite(rawMaxWriteOps) ? rawMaxWriteOps : 12)),
    disableThinking: Boolean(cfg.disableThinking)
  });
  const canEncrypt = Boolean(
    safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()
  );
  const payload = canEncrypt ? safeStorage.encryptString(raw) : Buffer.from(raw, 'utf8');
  fs.writeFileSync(file, payload, { mode: 0o600 });
}

interface ToolCallEntry {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface ChatMsg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ToolCallEntry[];
}

export function isLocalAiEndpoint(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

export function buildThinkingDisableFields(baseUrl: string, model: string): Record<string, unknown> {
  const lowerUrl = baseUrl.toLowerCase();
  const lowerModel = model.toLowerCase();
  if (lowerUrl.includes('openrouter.ai')) {
    return { reasoning: { effort: 'none', exclude: true } };
  }
  if (isLocalAiEndpoint(baseUrl)) {
    return { think: false, chat_template_kwargs: { enable_thinking: false } };
  }
  if (
    /(?:^|\/)(?:o[134]\b|gpt-[56]|gemini-[34]|gemini-helium)/i.test(lowerModel) ||
    lowerUrl.includes('generativelanguage.googleapis.com')
  ) {
    return { reasoning_effort: 'low' };
  }
  if (/(?:^|\/)(?:qwen[34]|qwq|deepseek-r1|deepseek-v4|deepseek-reasoner|glm-5)/i.test(lowerModel)) {
    return { enable_thinking: false };
  }
  return { enable_thinking: false };
}

const liveAiRunControllers = new Set<AbortController>();

export function abortAllActiveAiRuns(): number {
  const count = liveAiRunControllers.size;
  for (const ctrl of liveAiRunControllers) {
    try {
      ctrl.abort();
    } catch {
      // ignore
    }
  }
  liveAiRunControllers.clear();
  return count;
}

function linkAbortSignals(externalSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
  wasExternallyAborted: () => boolean;
} {
  const ctrl = new AbortController();
  let externalAborted = Boolean(externalSignal?.aborted);
  if (externalAborted) ctrl.abort();
  const onExternalAbort = (): void => {
    externalAborted = true;
    ctrl.abort();
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return {
    signal: ctrl.signal,
    wasExternallyAborted: () => externalAborted || Boolean(externalSignal?.aborted),
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  };
}

async function consumeChatCompletionResponse(
  resp: Response,
  requestId: string,
  signal: AbortSignal,
  onStreamEvent?: (ev: AiStreamEventPayload) => void
): Promise<{
  content: string;
  toolCalls: ToolCallEntry[];
  promptTokens: number;
  completionTokens: number;
}> {
  if (signal.aborted) {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  }
  const ctype = (resp.headers.get('content-type') ?? '').toLowerCase();
  if (!ctype.includes('text/event-stream') || !resp.body) {
    const data = (await resp.json()) as {
      choices?: Array<{ message?: ChatMsg }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    if (signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    const msg = data.choices?.[0]?.message;
    const text = msg?.content ?? '';
    if (text && onStreamEvent) onStreamEvent({ requestId, type: 'delta', delta: text });
    return {
      content: text,
      toolCalls: msg?.tool_calls ?? [],
      promptTokens: data.usage?.prompt_tokens ?? 0,
      completionTokens: data.usage?.completion_tokens ?? 0
    };
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let promptTokens = 0;
  let completionTokens = 0;
  const toolCallByIndex = new Map<number, ToolCallEntry>();

  let rejectOnAbort: ((reason?: unknown) => void) | null = null;
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    rejectOnAbort?.(err);
  };
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = reject;
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });

  const handleSseLine = (rawLine: string): void => {
    if (signal.aborted) return;
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let parsed: {
      choices?: Array<{
        delta?: {
          content?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (parsed.usage) {
      promptTokens = parsed.usage.prompt_tokens ?? promptTokens;
      completionTokens = parsed.usage.completion_tokens ?? completionTokens;
    }
    const delta = parsed.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      content += delta.content;
      onStreamEvent?.({ requestId, type: 'delta', delta: delta.content });
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = typeof tc.index === 'number' ? tc.index : 0;
      const cur = toolCallByIndex.get(idx) ?? {
        id: tc.id || `call_${idx}`,
        type: 'function' as const,
        function: { name: '', arguments: '' }
      };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.function.name += tc.function.name;
      if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
      toolCallByIndex.set(idx, cur);
    }
  };

  try {
    while (true) {
      const { value, done } = await Promise.race([reader.read(), abortPromise]);
      if (signal.aborted) {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        handleSseLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (signal.aborted) {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          throw err;
        }
      }
    }
    if (!signal.aborted) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const l of buffer.split('\n')) handleSseLine(l);
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch {}
  }

  const toolCalls = [...toolCallByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((v) => v.function.name.length > 0);
  return { content, toolCalls, promptTokens, completionTokens };
}

export async function testAiConnection(
  config: AiConfigPayload,
  fetchImpl: typeof fetch = fetch
): Promise<AiConnectionTestResult> {
  const started = Date.now();
  const base = normalizeAiEndpointBase(config.baseUrl);
  if (!base || !/^https?:\/\//i.test(base)) {
    return { ok: false, latencyMs: 0, message: '请输入以 http:// 或 https:// 开头的模型接口地址' };
  }
  if (!config.apiKey.trim() && !isLocalAiEndpoint(base)) {
    return { ok: false, latencyMs: 0, message: '远端模型服务需要先填写 API Key' };
  }
  const headers = buildAiRequestHeaders(base, config.apiKey, false);
  const { signal, cleanup } = linkAbortSignals(undefined, 12_000);
  try {
    const modelsRes = await fetchImpl(`${base}/models`, { method: 'GET', headers, signal });
    const latencyMs = Math.max(1, Date.now() - started);
    if (modelsRes.ok) {
      const json = (await modelsRes.json().catch(() => ({}))) as {
        data?: Array<{ id?: string; name?: string }>;
        models?: Array<{ id?: string; name?: string }>;
      };
      const rawEntries = Array.isArray(json.data)
        ? json.data
        : Array.isArray(json.models)
          ? json.models
          : [];
      const seen = new Set<string>();
      const normalizedIds: string[] = [];
      for (const entry of rawEntries) {
        const cleaned = String(entry?.id ?? entry?.name ?? '')
          .trim()
          .replace(/^models\//i, '');
        if (!cleaned || seen.has(cleaned)) continue;
        seen.add(cleaned);
        normalizedIds.push(cleaned);
      }
      const discovered = normalizedIds.slice(0, 150);
      const wanted = config.model.trim().replace(/^models\//i, '');
      const hit =
        !wanted ||
        discovered.length === 0 ||
        discovered.some((id) => id === wanted || id.includes(wanted));
      return {
        ok: true,
        latencyMs,
        models: discovered,
        message: hit
          ? `连接正常（${latencyMs} ms${discovered.length > 0 ? `，已拉取 ${discovered.length} 个模型` : ''}，${wanted || '默认'} 就绪）`
          : `接口连通（${latencyMs} ms，已拉取 ${discovered.length} 个模型），列表中未见「${wanted}」，可从下方候选模型直接选用`
      };
    }
    if (modelsRes.status === 401 || modelsRes.status === 403) {
      return { ok: false, latencyMs, message: `鉴权未通过（HTTP ${modelsRes.status}），请检查 API Key` };
    }
    const probeRes = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: buildAiRequestHeaders(base, config.apiKey, true),
      body: JSON.stringify({
        model: config.model.trim().replace(/^models\//i, '') || DEFAULT_AI_CONFIG.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1
      }),
      signal
    });
    const probeLatency = Math.max(1, Date.now() - started);
    if (probeRes.ok) {
      return { ok: true, latencyMs: probeLatency, message: `连接正常（${probeLatency} ms，模型响应就绪）` };
    }
    const errText = (await probeRes.text().catch(() => '')).slice(0, 140);
    return { ok: false, latencyMs: probeLatency, message: `模型接口返回 HTTP ${probeRes.status}：${errText}` };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - started);
    return {
      ok: false,
      latencyMs,
      message: `无法连接到 ${base}：${err instanceof Error ? err.message : String(err)}`
    };
  } finally {
    cleanup();
  }
}

export async function runAiAgent(params: {
  config: AiConfigPayload;
  adapter: ExtendedMainOperationAdapter;
  prompt: string;
  activeDeskId: string | null;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  requestId?: string;
  signal?: AbortSignal;
  onStreamEvent?: (ev: AiStreamEventPayload) => void;
  fetchImpl?: typeof fetch;
}): Promise<AiRunResult> {
  const {
    config,
    adapter,
    prompt,
    activeDeskId,
    history = [],
    requestId = 'ai-req',
    signal: externalSignal,
    onStreamEvent,
    fetchImpl = fetch
  } = params;
  const budget = new AgentBudget({
    maxSteps: config.maxSteps,
    maxTotalTokens: config.maxTotalTokens,
    maxWriteOps: config.maxWriteOps,
    maxDurationMs: 120_000
  });
  const steps: AiToolStepLog[] = [];
  let latestPartialReply = '';

  const normalizedBase = normalizeAiEndpointBase(config.baseUrl);
  if (!config.apiKey.trim() && !isLocalAiEndpoint(normalizedBase)) {
    return {
      ok: false,
      reply: '',
      error: '请先在 AI 助手设置中填写 API Key（若使用本地 Ollama / LM Studio，请将 Base URL 设为 http://127.0.0.1:11434/v1 等本机地址）。',
      steps,
      budget: budget.snapshot()
    };
  }

  const endpoint = `${normalizedBase}/chat/completions`;
  const tools = getExtendedOpenAiTools();
  const deskContextTail = activeDeskId
    ? `[当前上下文：活动白板 ID = ${activeDeskId}]`
    : '[当前上下文：当前未指定活动白板，可先调用 list_desks]';
  const messages: ChatMsg[] = [
    { role: 'system', content: STATIC_CURE_AI_SYSTEM_PROMPT },
    ...history.slice(-8).map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: `${prompt}\n\n${deskContextTail}` }
  ];

  const headers = buildAiRequestHeaders(normalizedBase, config.apiKey, true);
  let allowVendorThinkingFields = Boolean(config.disableThinking);

  const runShutdownCtrl = new AbortController();
  liveAiRunControllers.add(runShutdownCtrl);
  const onParentAbort = (): void => runShutdownCtrl.abort();
  if (externalSignal?.aborted) runShutdownCtrl.abort();
  else externalSignal?.addEventListener('abort', onParentAbort, { once: true });
  const effectiveSignal = runShutdownCtrl.signal;

  try {
    while (true) {
      if (effectiveSignal.aborted) {
        return {
          ok: false,
          aborted: true,
          reply: latestPartialReply,
          error: '已停止生成',
          steps,
          budget: budget.snapshot()
        };
      }
      budget.consumeStep();
      const stepNum = budget.snapshot().steps;

      const linked = linkAbortSignals(effectiveSignal, 60_000);
      let parsedTurn: Awaited<ReturnType<typeof consumeChatCompletionResponse>>;
      try {
        const sendCompletionRequest = async (includeThinkingFields: boolean): Promise<Response> => {
          const extra = includeThinkingFields ? buildThinkingDisableFields(normalizedBase, config.model) : {};
          return fetchImpl(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: config.model.trim().replace(/^models\//i, '') || DEFAULT_AI_CONFIG.model,
              messages,
              tools,
              tool_choice: 'auto',
              temperature: 0.3,
              stream: true,
              ...extra
            }),
            signal: linked.signal
          });
        };

        let resp = await sendCompletionRequest(allowVendorThinkingFields);
        if (!resp.ok && resp.status === 400 && allowVendorThinkingFields) {
          allowVendorThinkingFields = false;
          resp = await sendCompletionRequest(false);
        }

        if (!resp.ok) {
          const errText = (await resp.text()).slice(0, 400);
          return {
            ok: false,
            reply: latestPartialReply,
            error: `模型接口返回 HTTP ${resp.status}：${errText}`,
            steps,
            budget: budget.snapshot()
          };
        }

        latestPartialReply = '';
        parsedTurn = await consumeChatCompletionResponse(resp, requestId, linked.signal, (ev) => {
          if (ev.type === 'delta' && ev.delta) latestPartialReply += ev.delta;
          onStreamEvent?.(ev);
        });
      } catch (err) {
        if (linked.wasExternallyAborted()) {
          const abortErr = new Error('已停止生成');
          abortErr.name = 'UserAbortError';
          throw abortErr;
        }
        throw err;
      } finally {
        linked.cleanup();
      }

      if (parsedTurn.promptTokens > 0 || parsedTurn.completionTokens > 0) {
        budget.recordTokens(parsedTurn.promptTokens, parsedTurn.completionTokens);
      }

      if (parsedTurn.toolCalls.length === 0) {
        return {
          ok: true,
          reply: parsedTurn.content.trim() || '（模型未返回正文）',
          steps,
          budget: budget.snapshot()
        };
      }

      messages.push({
        role: 'assistant',
        content: parsedTurn.content || null,
        tool_calls: parsedTurn.toolCalls
      });

      for (const call of parsedTurn.toolCalls) {
        if (effectiveSignal.aborted) {
          return {
            ok: false,
            aborted: true,
            reply: latestPartialReply,
            error: '已停止生成',
            steps,
            budget: budget.snapshot()
          };
        }
        const name = call.function.name;
        const kind = getExtendedOperationKind(name);
        let args: unknown = {};
        try {
          args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
        } catch {
          args = {};
        }
        try {
          const result = await invokeExtendedOperation(name, args, { actor: 'ai', adapter }, budget);
          const safeResult =
            name === 'capture_desk_screenshot' && result && typeof result === 'object' && 'base64' in result
              ? { available: true, mime: 'image/png', bytes: String((result as { base64?: string }).base64 ?? '').length }
              : result;
          const serialized = JSON.stringify(safeResult);
          const stepLog: AiToolStepLog = {
            step: stepNum,
            tool: name,
            argsPreview: JSON.stringify(args).slice(0, 120),
            resultPreview: serialized.slice(0, 180),
            kind,
            ok: true
          };
          steps.push(stepLog);
          onStreamEvent?.({ requestId, type: 'step', step: stepLog });
          messages.push({ role: 'tool', tool_call_id: call.id, content: serialized.slice(0, 12_000) });
        } catch (err) {
          if (err instanceof BudgetExceededError) throw err;
          const errMsg = err instanceof Error ? err.message : String(err);
          const stepLog: AiToolStepLog = {
            step: stepNum,
            tool: name,
            argsPreview: JSON.stringify(args).slice(0, 120),
            resultPreview: errMsg.slice(0, 180),
            kind,
            ok: false
          };
          steps.push(stepLog);
          onStreamEvent?.({ requestId, type: 'step', step: stepLog });
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: errMsg }) });
        }
      }
    }
  } catch (err) {
    if (err instanceof Error && (err.name === 'UserAbortError' || effectiveSignal.aborted)) {
      return {
        ok: false,
        aborted: true,
        reply: latestPartialReply,
        error: '已停止生成',
        steps,
        budget: budget.snapshot()
      };
    }
    if (err instanceof BudgetExceededError) {
      return { ok: false, reply: latestPartialReply, error: err.message, steps, budget: err.snapshot };
    }
    return {
      ok: false,
      reply: latestPartialReply,
      error: err instanceof Error ? err.message : String(err),
      steps,
      budget: budget.snapshot()
    };
  } finally {
    externalSignal?.removeEventListener('abort', onParentAbort);
    liveAiRunControllers.delete(runShutdownCtrl);
  }
}
