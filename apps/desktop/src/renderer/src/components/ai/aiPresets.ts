export interface AiProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  defaultModel: string;
  models: readonly string[];
  local?: boolean;
}

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'ollama',
    label: 'Ollama 本地',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3.5:9b',
    models: ['qwen3.5:9b', 'qwen3.8:27b', 'qwen4:35b-a3b', 'gemma3:12b'],
    local: true
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner']
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6-luna',
    models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-5.4-mini']
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-helium',
    models: ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash-lite']
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-haiku-5-5',
    models: ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    models: [
      'deepseek-ai/DeepSeek-V4.1-Flash',
      'deepseek-ai/DeepSeek-V4-Pro',
      'Qwen/Qwen3.8-27B',
      'zai-org/GLM-5.3-Flash'
    ]
  },
  {
    id: 'bailian',
    label: '阿里云百炼',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3.8-plus',
    models: ['qwen3.8-plus', 'qwen3.8-max', 'qwen3.8-flash', 'deepseek-v4']
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-4-neon',
    models: [
      'google/gemini-4-neon',
      'google/gemini-4-carbon',
      'deepseek/deepseek-v4.1-flash',
      'openai/gpt-6-luna',
      'anthropic/claude-sonnet-5-6',
      'qwen/qwen3.8-27b'
    ]
  },
  {
    id: 'groq',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-120b',
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b']
  }
];

export function normalizeProviderBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  if (/^https?:\/\/generativelanguage\.googleapis\.com\/v1(?:beta|alpha)$/i.test(trimmed)) {
    return `${trimmed}/openai`;
  }
  return trimmed;
}

export function resolveActiveAiProviderPreset(baseUrl: string): AiProviderPreset | null {
  const normalized = normalizeProviderBaseUrl(baseUrl).toLowerCase();
  if (!normalized) return null;
  for (const preset of AI_PROVIDER_PRESETS) {
    if (preset.baseUrl.toLowerCase() === normalized) {
      return preset;
    }
  }
  if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):11434(?:\/v1)?$/i.test(normalized)) {
    return AI_PROVIDER_PRESETS[0] ?? null;
  }
  try {
    const host = new URL(normalized).hostname.toLowerCase();
    for (const preset of AI_PROVIDER_PRESETS) {
      if (preset.local) continue;
      if (new URL(preset.baseUrl).hostname.toLowerCase() === host) {
        return preset;
      }
    }
  } catch {
    // ignore malformed partial URL while typing
  }
  return null;
}
