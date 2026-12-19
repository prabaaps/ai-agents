import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

export const DEFAULT_RULES = Object.freeze({
  ignore_paths: [],
  critical_resource_types: [],
  custom_instructions: null,
  provider: null,
  model: null,
});

const num = (v, fallback) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : fallback;
};

const bool = (v, fallback) => {
  if (v === undefined || v === '') return fallback;
  return !['false', '0', 'no', 'off'].includes(String(v).trim().toLowerCase());
};

/** Environment-derived configuration. Pure function of `env` for testability. */
export function loadConfig(env = process.env) {
  const provider = (env.LLM_PROVIDER || 'anthropic').toLowerCase();
  const temperature = Math.min(1, Math.max(0, num(env.LLM_TEMPERATURE, 0)));
  return {
    provider,
    temperature,
    anthropic: {
      apiKey: env.ANTHROPIC_API_KEY,
      model: env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001',
      maxTokens: num(env.ANTHROPIC_MAX_TOKENS, 16384),
      promptCache: bool(env.ANTHROPIC_PROMPT_CACHE_ENABLED, true),
    },
    openai: {
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL || 'gpt-4.1-mini',
      maxTokens: num(env.OPENAI_MAX_TOKENS, 16384),
      baseUrl: (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    },
    bitbucket: {
      username: env.BITBUCKET_USERNAME,
      apiToken: env.BITBUCKET_API_TOKEN,
      workspace: env.BITBUCKET_WORKSPACE,
    },
  };
}

/** Load `.tf-review.json` from `cwd` (if present) merged over defaults. */
export function loadRules(cwd = process.cwd()) {
  const file = path.join(cwd, '.tf-review.json');
  const rules = { ...DEFAULT_RULES, ignore_paths: [], critical_resource_types: [] };
  if (!fs.existsSync(file)) return rules;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid .tf-review.json: ${err.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid .tf-review.json: expected a JSON object');
  }
  for (const key of Object.keys(DEFAULT_RULES)) {
    if (parsed[key] !== undefined) rules[key] = parsed[key];
  }
  for (const key of ['ignore_paths', 'critical_resource_types']) {
    if (!Array.isArray(rules[key])) throw new Error(`Invalid .tf-review.json: "${key}" must be an array`);
  }
  return rules;
}
