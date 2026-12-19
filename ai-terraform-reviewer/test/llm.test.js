import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, loadRules, DEFAULT_RULES } from '../src/config.js';
import { anthropicSystem, generateSummary, resolveLlmSettings } from '../src/llm.js';
import { isRetryable, stripWrappingFence, withRetry } from '../src/util.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const noSleep = async () => {};
const prompt = { system: 'SYS', user: 'USER' };

function anthropicStub(responses) {
  const calls = [];
  const queue = [...responses];
  return {
    calls,
    client: {
      messages: {
        create: async (args) => {
          calls.push(args);
          const next = queue.shift();
          if (next instanceof Error) throw next;
          return next;
        },
      },
    },
  };
}

const ok = (text = '# Summary', extra = {}) => ({
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 5 },
  ...extra,
});
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

test('config defaults', () => {
  const c = loadConfig({});
  assert.equal(c.provider, 'anthropic');
  assert.equal(c.temperature, 0);
  assert.equal(c.anthropic.model, 'claude-haiku-4-5-20251001');
  assert.equal(c.anthropic.maxTokens, 16384);
  assert.equal(c.anthropic.promptCache, true);
  assert.equal(c.openai.model, 'gpt-4.1-mini');
  assert.equal(c.openai.baseUrl, 'https://api.openai.com/v1');
});

test('LLM_TEMPERATURE is clamped to 0..1', () => {
  assert.equal(loadConfig({ LLM_TEMPERATURE: '0.3' }).temperature, 0.3);
  assert.equal(loadConfig({ LLM_TEMPERATURE: '5' }).temperature, 1);
  assert.equal(loadConfig({ LLM_TEMPERATURE: '-2' }).temperature, 0);
  assert.equal(loadConfig({ LLM_TEMPERATURE: 'abc' }).temperature, 0);
});

test('ANTHROPIC_PROMPT_CACHE_ENABLED parsing', () => {
  assert.equal(loadConfig({ ANTHROPIC_PROMPT_CACHE_ENABLED: 'false' }).anthropic.promptCache, false);
  assert.equal(loadConfig({ ANTHROPIC_PROMPT_CACHE_ENABLED: 'TRUE' }).anthropic.promptCache, true);
  assert.equal(loadConfig({ ANTHROPIC_PROMPT_CACHE_ENABLED: '0' }).anthropic.promptCache, false);
});

test('.tf-review.json is merged over defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfr-'));
  assert.deepEqual(loadRules(dir), DEFAULT_RULES);

  fs.writeFileSync(path.join(dir, '.tf-review.json'), JSON.stringify({ ignore_paths: ['a.*'], model: 'claude-x' }));
  const r = loadRules(dir);
  assert.deepEqual(r.ignore_paths, ['a.*']);
  assert.equal(r.model, 'claude-x');
  assert.deepEqual(r.critical_resource_types, []);
  assert.equal(r.custom_instructions, null);
  assert.equal(r.provider, null);

  fs.writeFileSync(path.join(dir, '.tf-review.json'), '{oops');
  assert.throws(() => loadRules(dir), /Invalid \.tf-review\.json/);
  fs.writeFileSync(path.join(dir, '.tf-review.json'), JSON.stringify({ ignore_paths: 'nope' }));
  assert.throws(() => loadRules(dir), /ignore_paths/);
});

test('Anthropic: system prompt is sent with cache_control ephemeral by default', async () => {
  const { client, calls } = anthropicStub([ok()]);
  const cfg = loadConfig({ ANTHROPIC_API_KEY: 'k', LLM_TEMPERATURE: '0.2' });
  const r = await generateSummary(prompt, cfg, {}, { anthropicClient: client, sleepFn: noSleep });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].system, [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }]);
  assert.equal(calls[0].model, 'claude-haiku-4-5-20251001');
  assert.equal(calls[0].max_tokens, 16384);
  assert.equal(calls[0].temperature, 0.2);
  assert.deepEqual(calls[0].messages, [{ role: 'user', content: 'USER' }]);
  assert.equal(r.text, '# Summary');
  assert.equal(r.provider, 'anthropic');
});

test('Anthropic: caching can be disabled', async () => {
  const { client, calls } = anthropicStub([ok()]);
  const cfg = loadConfig({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_PROMPT_CACHE_ENABLED: 'false' });
  await generateSummary(prompt, cfg, {}, { anthropicClient: client });
  assert.equal(calls[0].system, 'SYS');
  assert.equal(anthropicSystem('s', false), 's');
});

test('wrapping code fences are stripped from the reply', async () => {
  const { client } = anthropicStub([ok('```markdown\n**Resources to Add:** 1\n\n| a | b |\n```')]);
  const r = await generateSummary(prompt, loadConfig({ ANTHROPIC_API_KEY: 'k' }), {}, { anthropicClient: client });
  assert.equal(r.text, '**Resources to Add:** 1\n\n| a | b |');

  assert.equal(stripWrappingFence('```\nplain\n```'), 'plain');
  assert.equal(stripWrappingFence('no fence'), 'no fence');
  const inner = 'intro\n```bash\nterraform apply\n```\noutro';
  assert.equal(stripWrappingFence(inner), inner, 'inner fences are preserved');
});

test('retries 529/overloaded with backoff (2 retries) then succeeds', async () => {
  const { client, calls } = anthropicStub([httpError(529), httpError(503), ok('done')]);
  const r = await generateSummary(prompt, loadConfig({ ANTHROPIC_API_KEY: 'k' }), {}, { anthropicClient: client, sleepFn: noSleep });
  assert.equal(calls.length, 3);
  assert.equal(r.text, 'done');
});

test('gives up after 2 retries', async () => {
  const { client, calls } = anthropicStub([httpError(429), httpError(429), httpError(429), ok()]);
  await assert.rejects(
    generateSummary(prompt, loadConfig({ ANTHROPIC_API_KEY: 'k' }), {}, { anthropicClient: client, sleepFn: noSleep }),
    /HTTP 429/,
  );
  assert.equal(calls.length, 3);
});

test('does not retry client errors', async () => {
  const { client, calls } = anthropicStub([httpError(400), ok()]);
  await assert.rejects(generateSummary(prompt, loadConfig({ ANTHROPIC_API_KEY: 'k' }), {}, { anthropicClient: client, sleepFn: noSleep }), /400/);
  assert.equal(calls.length, 1);
});

test('network errors are retryable', async () => {
  const { client, calls } = anthropicStub([Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }), ok('x')]);
  await generateSummary(prompt, loadConfig({ ANTHROPIC_API_KEY: 'k' }), {}, { anthropicClient: client, sleepFn: noSleep });
  assert.equal(calls.length, 2);
  assert.ok(isRetryable({ message: 'Overloaded' }));
  assert.ok(isRetryable({ status: 500 }));
  assert.ok(!isRetryable({ status: 401 }));
  assert.ok(!isRetryable(null));
});

test('withRetry uses exponential, jittered delays', async () => {
  const delays = [];
  let n = 0;
  await withRetry(
    async () => {
      n += 1;
      if (n < 4) throw httpError(503);
      return 'ok';
    },
    { retries: 3, baseMs: 100, maxMs: 10_000, sleepFn: async (ms) => delays.push(ms) },
  );
  assert.equal(delays.length, 3);
  // delay_k lies in [ceil/2, ceil*1.5) with ceil = 100 * 2^k
  delays.forEach((d, k) => {
    const ceil = 100 * 2 ** k;
    assert.ok(d >= ceil / 2 && d < ceil * 1.5, `delay ${d} within jitter band of ${ceil}`);
  });
});

test('missing API key fails fast', async () => {
  await assert.rejects(generateSummary(prompt, loadConfig({}), {}), /ANTHROPIC_API_KEY is not set/);
  await assert.rejects(generateSummary(prompt, loadConfig({ LLM_PROVIDER: 'openai' }), {}), /OPENAI_API_KEY is not set/);
});

test('empty reply is an error', async () => {
  const { client } = anthropicStub([ok('   ')]);
  await assert.rejects(generateSummary(prompt, loadConfig({ ANTHROPIC_API_KEY: 'k' }), {}, { anthropicClient: client }), /empty response/);
});

test('OpenAI: chat/completions via fetch, normalized to the same shape', async () => {
  const seen = [];
  const fetchStub = async (url, init, timeout) => {
    seen.push({ url, init, timeout });
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'from openai' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      }),
    };
  };
  const cfg = loadConfig({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: 'http://localhost:9999/v1/', OPENAI_MAX_TOKENS: '2048' });
  const r = await generateSummary(prompt, cfg, {}, { fetch: fetchStub });

  assert.equal(seen[0].url, 'http://localhost:9999/v1/chat/completions');
  assert.equal(seen[0].init.headers.authorization, 'Bearer sk-test');
  assert.equal(seen[0].timeout, 120_000);
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.model, 'gpt-4.1-mini');
  assert.equal(body.max_tokens, 2048);
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'USER' },
  ]);
  assert.deepEqual(
    { text: r.text, stopReason: r.stopReason, provider: r.provider, in: r.usage.inputTokens, out: r.usage.outputTokens },
    { text: 'from openai', stopReason: 'max_tokens', provider: 'openai', in: 7, out: 3 },
  );
});

test('OpenAI: retries 429 then succeeds', async () => {
  let n = 0;
  const fetchStub = async () => {
    n += 1;
    if (n === 1) return { ok: false, status: 429, text: async () => 'slow down' };
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }) };
  };
  const cfg = loadConfig({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k' });
  const r = await generateSummary(prompt, cfg, {}, { fetch: fetchStub, sleepFn: noSleep });
  assert.equal(n, 2);
  assert.equal(r.stopReason, 'end_turn');
});

test('per-repo rules override provider and model', () => {
  const cfg = loadConfig({ ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o' });
  const s = resolveLlmSettings(cfg, { provider: 'openai', model: 'gpt-x' });
  assert.equal(s.provider, 'openai');
  assert.equal(s.model, 'gpt-x');
  assert.equal(s.apiKey, 'o');
  assert.equal(resolveLlmSettings(cfg, { model: 'claude-opus' }).model, 'claude-opus');
  assert.throws(() => resolveLlmSettings(cfg, { provider: 'gemini' }), /Unsupported LLM provider/);
});
