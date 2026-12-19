import { logger } from './logger.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Truncate a string to `max` chars, marking the cut. */
export function truncate(str, max) {
  if (typeof str !== 'string') return str;
  if (str.length <= max) return str;
  return `${str.slice(0, max)}…[truncated ${str.length - max} chars]`;
}

/** Stringify any value for display / diffing, then truncate. */
export function truncateValue(value, max) {
  if (value === undefined) return undefined;
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  return truncate(s, max);
}

/**
 * Glob -> RegExp. `*` matches any chars (including dots and slashes), anchored.
 * Every other character is matched literally.
 */
export function globToRegExp(glob) {
  const escaped = String(glob)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`);
}

export function matchesAny(value, globs = []) {
  return globs.some((g) => globToRegExp(g).test(value));
}

export function isRetryable(err) {
  if (!err) return false;
  const status = err.status ?? err.statusCode ?? err.response?.status;
  if (status === 429 || status === 529 || (status >= 500 && status < 600)) return true;
  const msg = `${err.name ?? ''} ${err.message ?? ''} ${err.code ?? ''} ${err.error?.type ?? ''}`.toLowerCase();
  return /overloaded|rate.?limit|timeout|timed out|abort|econnreset|econnrefused|etimedout|enotfound|eai_again|socket hang up|network|fetch failed|epipe/.test(
    msg,
  );
}

/**
 * Retry with exponential backoff + full jitter.
 * `retries` = number of retries after the first attempt.
 */
export async function withRetry(fn, { retries = 2, baseMs = 500, maxMs = 8000, label = 'request', sleepFn = sleep } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) throw err;
      const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
      const delay = Math.floor(Math.random() * ceiling) + Math.floor(ceiling / 2);
      attempt += 1;
      logger.warn(`${label} failed (${err.status ?? err.code ?? err.message}); retry ${attempt}/${retries} in ${delay}ms`);
      await sleepFn(delay);
    }
  }
}

/** fetch with an overall timeout. */
export async function fetchWithTimeout(url, options = {}, timeoutMs = 120_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Remove a wrapping ``` / ```markdown fence if the whole reply is fenced. */
export function stripWrappingFence(text) {
  if (typeof text !== 'string') return text;
  const trimmed = text.trim();
  const m = trimmed.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```$/);
  return m ? m[1].trim() : trimmed;
}
