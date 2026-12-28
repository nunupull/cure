import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AI_CONFIG,
  STATIC_CURE_AI_SYSTEM_PROMPT,
  buildAiRequestHeaders,
  buildThinkingDisableFields,
  loadAiConfigFile,
  normalizeAiEndpointBase,
  runAiAgent,
  saveAiConfigFile,
  testAiConnection
} from '../aiRunner';
import {
  OFFSCREEN_PDF_CSP,
  OFFSCREEN_PDF_WEB_PREFERENCES,
  enforcePrintReadyHtmlCsp,
  renderHtmlOffscreenToPdfBuffer
} from '../ipc/blobClipperIpc';
import type { ExtendedMainOperationAdapter } from '../localBridge';
import type { AiStreamEventPayload } from '../../shared/ipc';

function createStubAdapter(): ExtendedMainOperationAdapter {
  return {
    listDesks: async () => [{ id: 'desk-1', title: '主白板', flowMode: 'spatial', cardCount: 2 }],
    getDeskOverview: async () => ({}),
    readManuscript: async () => ({ title: '主白板', markdown: '' }),
    searchLeaves: async () => [],
    getLeaf: async () => null,
    createLeaf: async () => ({ leafId: 'leaf-1', title: '新卡' }),
    updateLeaf: async () => ({ ok: true, leafId: 'leaf-1' }),
    createFolio: async () => ({ folioId: 'folio-1', title: '分组' }),
    connectNodes: async () => ({ threadId: 'thread-1' }),
    listSources: async () => [
      { id: 'src-1', kind: 'pdf', title: 'Attention Is All You Need', pageCount: 15, annotationCount: 1 }
    ],
    searchSources: async (query) => [
      {
        sourceId: 'src-1',
        title: 'Attention Is All You Need',
        kind: 'pdf',
        citekey: 'vaswani2017attention',
        author: 'Vaswani et al.',
        year: '2017',
        page: 5,
        snippet: `Matched ${query}: [[Scaled]] Dot-Product Attention`
      }
    ],
    getSourceAnnotations: async () => ({
      source: {
        id: 'src-1',
        title: 'Attention Is All You Need',
        kind: 'pdf',
        citekey: 'vaswani2017attention',
        author: 'Vaswani et al.',
        year: '2017',
        pageCount: 15
      },
      annotations: []
    }),
    captureScreenshot: async () => ({ available: false })
  };
}

function makeSseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const ev of events) {
        const line = typeof ev === 'string' ? `data: ${ev}\n\n` : `data: ${JSON.stringify(ev)}\n\n`;
        ctrl.enqueue(encoder.encode(line));
      }
      ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
      ctrl.close();
    }
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
  });
}

describe('v0.6.0 aiRunner Static Prefix Cache, SSE Tool Streaming, Abort & Offscreen PDF Safety', () => {
  it('keeps system prompt 100% byte-stable across desk switches and streams grounded search_sources citations', async () => {
    const capturedSystemPrompts: string[] = [];
    const capturedUserMessages: string[] = [];
    let callIdx = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string }>;
      };
      capturedSystemPrompts.push(body.messages[0]?.content ?? '');
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      capturedUserMessages.push(lastUser?.content ?? '');
      callIdx += 1;

      if (callIdx === 1 || callIdx === 3) {
        return makeSseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_src_1',
                      function: { name: 'search_sources', arguments: '{"query":"Attention"}' }
                    }
                  ]
                }
              }
            ]
          },
          { usage: { prompt_tokens: 120, completion_tokens: 18 } }
        ]);
      }
      return makeSseResponse([
        { choices: [{ delta: { content: '根据文献 ' } }] },
        { choices: [{ delta: { content: '[@vaswani2017attention, p. 5]，缩放点积注意力有效稳定梯度。' } }] },
        { usage: { prompt_tokens: 180, completion_tokens: 28 } }
      ]);
    };

    const streamEvents: AiStreamEventPayload[] = [];
    const resA = await runAiAgent({
      config: { ...DEFAULT_AI_CONFIG, baseUrl: 'http://127.0.0.1:11434/v1' },
      adapter: createStubAdapter(),
      prompt: '总结注意力机制',
      activeDeskId: 'desk-alpha',
      requestId: 'req-1',
      onStreamEvent: (ev) => streamEvents.push(ev),
      fetchImpl: mockFetch
    });

    const resB = await runAiAgent({
      config: { ...DEFAULT_AI_CONFIG, baseUrl: 'http://127.0.0.1:11434/v1' },
      adapter: createStubAdapter(),
      prompt: '总结注意力机制',
      activeDeskId: 'desk-beta',
      requestId: 'req-2',
      fetchImpl: mockFetch
    });

    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    expect(resA.reply).toContain('[@vaswani2017attention, p. 5]');
    expect(resA.steps).toHaveLength(1);
    expect(resA.steps[0]?.tool).toBe('search_sources');

    // System prompt MUST be 100% identical byte-for-byte across desk-alpha and desk-beta!
    expect(capturedSystemPrompts.every((s) => s === STATIC_CURE_AI_SYSTEM_PROMPT)).toBe(true);
    expect(STATIC_CURE_AI_SYSTEM_PROMPT).not.toContain('desk-alpha');
    expect(capturedUserMessages[0]).toContain('desk-alpha');
    expect(capturedUserMessages[2]).toContain('desk-beta');

    expect(streamEvents.some((e) => e.type === 'step' && e.step?.tool === 'search_sources')).toBe(true);
    expect(
      streamEvents
        .filter((e) => e.type === 'delta')
        .map((e) => e.delta)
        .join('')
    ).toContain('[@vaswani2017attention, p. 5]');
  });

  it('supports AbortController cancellation, disableThinking 400 fallback, and testAiConnection', async () => {
    // 1. disableThinking HTTP 400 auto-fallback to clean standard OpenAI body
    let attempts = 0;
    const fallbackRes = await runAiAgent({
      config: {
        ...DEFAULT_AI_CONFIG,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test-key',
        model: 'strict-model',
        disableThinking: true
      },
      adapter: createStubAdapter(),
      prompt: '你好',
      activeDeskId: null,
      fetchImpl: async (_url, init) => {
        attempts += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if ('enable_thinking' in parsed) {
          return new Response('Unrecognized request argument: enable_thinking', { status: 400 });
        }
        return makeSseResponse([{ choices: [{ delta: { content: '直答成功' } }] }]);
      }
    });
    expect(attempts).toBe(2);
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.reply).toBe('直答成功');

    // 2. AbortController immediate cancellation
    const abortCtrl = new AbortController();
    const pendingRun = runAiAgent({
      config: { ...DEFAULT_AI_CONFIG, baseUrl: 'http://127.0.0.1:11434/v1' },
      adapter: createStubAdapter(),
      prompt: '长任务',
      activeDeskId: null,
      signal: abortCtrl.signal,
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    });
    setTimeout(() => abortCtrl.abort(), 15);
    const abortedRes = await pendingRun;
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.aborted).toBe(true);
    expect(abortedRes.error).toContain('已停止生成');

    // 3. Mid-SSE-stream AbortController cancellation (after chunk 1, before chunk 2!)
    const midAbortCtrl = new AbortController();
    let streamCanceled = false;
    let delayedChunkTimer: ReturnType<typeof setTimeout> | null = null;
    const midStreamRes = await runAiAgent({
      config: { ...DEFAULT_AI_CONFIG, baseUrl: 'http://127.0.0.1:11434/v1' },
      adapter: createStubAdapter(),
      prompt: '流式长回答',
      activeDeskId: null,
      signal: midAbortCtrl.signal,
      onStreamEvent: (ev) => {
        if (ev.type === 'delta' && ev.delta?.includes('第一段已输出')) {
          midAbortCtrl.abort();
        }
      },
      fetchImpl: async () => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"第一段已输出"}}]}\n\n')
            );
            delayedChunkTimer = setTimeout(() => {
              try {
                ctrl.enqueue(
                  encoder.encode('data: {"choices":[{"delta":{"content":"不应出现的第二段"}}]}\n\n')
                );
                ctrl.close();
              } catch {}
            }, 500);
          },
          cancel() {
            streamCanceled = true;
            if (delayedChunkTimer) clearTimeout(delayedChunkTimer);
          }
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
        });
      }
    });
    expect(midStreamRes.ok).toBe(false);
    expect(midStreamRes.aborted).toBe(true);
    expect(midStreamRes.reply).toBe('第一段已输出');
    expect(midStreamRes.reply).not.toContain('不应出现的第二段');
    expect(streamCanceled).toBe(true);

    // 4. testAiConnection diagnostic + /models stripping of leading "models/" prefix
    const diag = await testAiConnection(
      {
        ...DEFAULT_AI_CONFIG,
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-test-key',
        model: 'gemini-helium'
      },
      async (url) => {
        expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models');
        return new Response(
          JSON.stringify({
            data: [
              { id: 'models/gemini-helium' },
              { id: 'models/gemini-4-neon' },
              { id: 'gemini-4-carbon' }
            ]
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          }
        );
      }
    );
    expect(diag.ok).toBe(true);
    expect(diag.models).toEqual(['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon']);
    expect(diag.message).toContain('gemini-helium');
  });

  it('normalizes Gemini/Anthropic endpoints, upgrades legacy unconfigured models, and covers late-2026 disableThinking families', () => {
    expect(DEFAULT_AI_CONFIG.model).toBe('qwen3.5:9b');
    expect(normalizeAiEndpointBase('https://generativelanguage.googleapis.com/v1beta/')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai'
    );
    expect(normalizeAiEndpointBase('https://generativelanguage.googleapis.com/v1alpha')).toBe(
      'https://generativelanguage.googleapis.com/v1alpha/openai'
    );
    expect(normalizeAiEndpointBase('https://api.deepseek.com/v1/chat/completions')).toBe(
      'https://api.deepseek.com/v1'
    );

    const anthropicHeaders = buildAiRequestHeaders('https://api.anthropic.com/v1', 'ant-test-key', true);
    expect(anthropicHeaders['anthropic-version']).toBe('2023-06-01');
    expect(anthropicHeaders['x-api-key']).toBe('ant-test-key');
    expect(anthropicHeaders.Authorization).toBe('Bearer ant-test-key');
    expect(anthropicHeaders['Content-Type']).toBe('application/json');

    expect(buildThinkingDisableFields('http://127.0.0.1:11434/v1', 'qwen4:35b-a3b')).toEqual({
      think: false,
      chat_template_kwargs: { enable_thinking: false }
    });
    expect(buildThinkingDisableFields('https://api.openai.com/v1', 'gpt-6-luna')).toEqual({
      reasoning_effort: 'low'
    });
    expect(
      buildThinkingDisableFields(
        'https://generativelanguage.googleapis.com/v1beta/openai',
        'gemini-helium'
      )
    ).toEqual({
      reasoning_effort: 'low'
    });
    expect(
      buildThinkingDisableFields('https://api.siliconflow.cn/v1', 'zai-org/GLM-5.3-Flash')
    ).toEqual({
      enable_thinking: false
    });
    expect(
      buildThinkingDisableFields('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.8-plus')
    ).toEqual({
      enable_thinking: false
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-ai-cfg-upgrade-'));
    try {
      saveAiConfigFile(tmpDir, {
        ...DEFAULT_AI_CONFIG,
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:7b',
        apiKey: ''
      });
      expect(loadAiConfigFile(tmpDir).model).toBe('qwen3.5:9b');

      saveAiConfigFile(tmpDir, {
        ...DEFAULT_AI_CONFIG,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: ''
      });
      expect(loadAiConfigFile(tmpDir).model).toBe('gpt-6-luna');

      // Configured user key preserves explicit user-selected model
      saveAiConfigFile(tmpDir, {
        ...DEFAULT_AI_CONFIG,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'user-configured-secret'
      });
      expect(loadAiConfigFile(tmpDir).model).toBe('gpt-4o-mini');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces javascript:false, strict CSP, script stripping, and guaranteed window/file cleanup in offscreen PDF renderer', async () => {
    expect(OFFSCREEN_PDF_WEB_PREFERENCES.javascript).toBe(false);
    expect(OFFSCREEN_PDF_WEB_PREFERENCES.sandbox).toBe(true);
    expect(OFFSCREEN_PDF_WEB_PREFERENCES.contextIsolation).toBe(true);
    expect(OFFSCREEN_PDF_WEB_PREFERENCES.nodeIntegration).toBe(false);

    const sanitized = enforcePrintReadyHtmlCsp(
      '<!doctype html><html><head><title>Test</title></head><body><h1>文稿</h1><script>alert(1)</script></body></html>'
    );
    expect(sanitized).not.toContain('<script');
    expect(sanitized).toContain(OFFSCREEN_PDF_CSP);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-offscreen-pdf-'));
    let destroyed = false;
    const capturedPrefs: Array<Record<string, unknown>> = [];
    let loadedFileExistsDuringPrint = false;

    try {
      const pdfBuf = await renderHtmlOffscreenToPdfBuffer({
        html: '<html><head></head><body><p>排版文稿</p><script>window.x=1</script></body></html>',
        pageSize: 'A4',
        tempDir: tmpDir,
        createWindow: (opts) => {
          capturedPrefs.push(opts.webPreferences as unknown as Record<string, unknown>);
          return {
            webContents: {
              setWindowOpenHandler: () => {},
              on: () => {},
              printToPDF: async () => Buffer.from('%PDF-1.7-mock')
            },
            loadFile: async (fp) => {
              loadedFileExistsDuringPrint = fs.existsSync(fp);
              const htmlOnDisk = fs.readFileSync(fp, 'utf8');
              expect(htmlOnDisk).not.toContain('<script');
              expect(htmlOnDisk).toContain(OFFSCREEN_PDF_CSP);
            },
            isDestroyed: () => destroyed,
            destroy: () => {
              destroyed = true;
            }
          };
        }
      });

      expect(pdfBuf.toString('utf8')).toBe('%PDF-1.7-mock');
      expect(loadedFileExistsDuringPrint).toBe(true);
      expect(capturedPrefs[0]?.javascript).toBe(false);
      expect(destroyed).toBe(true);
      expect(fs.readdirSync(tmpDir)).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
