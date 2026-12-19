import Anthropic from '@anthropic-ai/sdk';
import { logger } from './logger.js';
import { fetchWithTimeout, stripWrappingFence, withRetry } from './util.js';

export const LLM_TIMEOUT_MS = 120_000;
export const LLM_RETRIES = 2;

const PROVIDERS = ['anthropic', 'openai'];

/** Resolve provider/model, letting per-repo rules override the environment. */
export function resolveLlmSettings(config, rules = {}) {
  const provider = String(rules.provider || config.provider || 'anthropic').toLowerCase();
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`Unsupported LLM provider "${provider}" (expected anthropic or openai)`);
  }
  const base = config[provider];
  return {
    provider,
    model: rules.model || base.model,
    maxTokens: base.maxTokens,
    apiKey: base.apiKey,
    temperature: config.temperature,
    promptCache: provider === 'anthropic' ? config.anthropic.promptCache : false,
    baseUrl: provider === 'openai' ? config.openai.baseUrl : undefined,
  };
}

/** System prompt as a plain string or, with caching on, a cache_control block. */
export function anthropicSystem(system, promptCache) {
  return promptCache ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] : system;
}

async function callAnthropic(settings, { system, user }, deps) {
  const client =
    deps.anthropicClient ?? new Anthropic({ apiKey: settings.apiKey, timeout: LLM_TIMEOUT_MS, maxRetries: 0 });
  const resp = await client.messages.create({
    model: settings.model,
    max_tokens: settings.maxTokens,
    temperature: settings.temperature,
    system: anthropicSystem(system, settings.promptCache),
    messages: [{ role: 'user', content: user }],
  });
  return {
    text: (resp.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join(''),
    stopReason: resp.stop_reason,
    usage: {
      inputTokens: resp.usage?.input_tokens,
      outputTokens: resp.usage?.output_tokens,
      cacheReadTokens: resp.usage?.cache_read_input_tokens,
      cacheCreationTokens: resp.usage?.cache_creation_input_tokens,
    },
  };
}

const OPENAI_STOP_REASONS = { stop: 'end_turn', length: 'max_tokens' };

async function callOpenAI(settings, { system, user }, deps) {
  const doFetch = deps.fetch ?? fetchWithTimeout;
  const res = await doFetch(
    `${settings.baseUrl}/chat/completions`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.apiKey}` },
      body: JSON.stringify({
        model: settings.model,
        max_tokens: settings.maxTokens,
        temperature: settings.temperature,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    },
    LLM_TIMEOUT_MS,
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`OpenAI request failed: ${res.status} ${body.slice(0, 500)}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json();
  const choice = json.choices?.[0];
  return {
    text: choice?.message?.content ?? '',
    stopReason: OPENAI_STOP_REASONS[choice?.finish_reason] ?? choice?.finish_reason,
    usage: { inputTokens: json.usage?.prompt_tokens, outputTokens: json.usage?.completion_tokens },
  };
}

/**
 * Generate the markdown summary. Both providers are normalized to
 * `{ text, stopReason, usage, provider, model }`.
 * @param {{system: string, user: string}} prompt
 * @param {ReturnType<import('./config.js').loadConfig>} config
 * @param {object} [rules] per-repo rules (provider / model override)
 * @param {{anthropicClient?: object, fetch?: Function, sleepFn?: Function}} [deps] test seams
 */
export async function generateSummary(prompt, config, rules = {}, deps = {}) {
  const settings = resolveLlmSettings(config, rules);
  if (!settings.apiKey) {
    const name = settings.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
    throw new Error(`${name} is not set (LLM_PROVIDER=${settings.provider})`);
  }

  logger.info(`Calling ${settings.provider} model ${settings.model}`);
  const call = settings.provider === 'anthropic' ? callAnthropic : callOpenAI;
  const result = await withRetry(() => call(settings, prompt, deps), {
    retries: LLM_RETRIES,
    label: `${settings.provider} request`,
    sleepFn: deps.sleepFn,
  });

  if (result.stopReason === 'max_tokens') {
    logger.warn(`LLM stopped at max_tokens (${settings.maxTokens}); the summary may be truncated. Raise the max-tokens setting.`);
  }
  const text = stripWrappingFence(result.text);
  if (!text) throw new Error('LLM returned an empty response');
  return { ...result, text, provider: settings.provider, model: settings.model };
}
