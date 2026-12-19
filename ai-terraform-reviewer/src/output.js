import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import { logger } from './logger.js';
import { postPullRequestComment } from './bitbucket.js';

export const OUTPUT_TARGETS = ['console', 'file', 'bitbucket'];

/** Parse `-o console,file,bitbucket` into a validated, de-duplicated list. */
export function parseOutputs(value = 'console') {
  const list = String(value)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) throw new Error('--output must list at least one of: console, file, bitbucket');
  const bad = list.filter((o) => !OUTPUT_TARGETS.includes(o));
  if (bad.length) throw new Error(`Unknown output target(s): ${bad.join(', ')} (expected ${OUTPUT_TARGETS.join(', ')})`);
  return [...new Set(list)];
}

const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');

/** `tf-summary-<ws>-<repo>-pr<id>.md`, or `tf-summary-local.md` without a PR target. */
export function defaultOutputFile({ workspace, repo, pr } = {}) {
  if (workspace && repo && pr !== undefined && pr !== null && pr !== '') {
    return `tf-summary-${safe(workspace)}-${safe(repo)}-pr${safe(pr)}.md`;
  }
  return 'tf-summary-local.md';
}

// ---------------------------------------------------------------------------
// Console markdown rendering
// ---------------------------------------------------------------------------

const RISK_WORDS = /\b(High|Medium|Low)\b/;

function severityColor(c, line) {
  if (line.includes('🔴')) return c.red;
  if (line.includes('🟡')) return c.yellow;
  if (line.includes('🟢')) return c.green;
  return null;
}

function colorRiskWord(c, line) {
  return line.replace(RISK_WORDS, (w) => (w === 'High' ? c.red(w) : w === 'Medium' ? c.yellow(w) : c.green(w)));
}

function inline(c, text) {
  return text
    .replace(/`([^`]+)`/g, (_, code) => c.cyan(code))
    .replace(/\*\*([^*]+)\*\*/g, (_, b) => c.bold(b))
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, (_, pre, i) => `${pre}${c.italic(i)}`);
}

const stripMd = (s) => s.replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1$2');

/** Display width: astral-plane emoji take two terminal cells. */
function displayWidth(s) {
  let w = 0;
  for (const ch of Array.from(s)) w += ch.codePointAt(0) > 0x1f000 ? 2 : 1;
  return w;
}

const splitRow = (line) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((s) => s.trim().replace(/\\\|/g, '|'));

const isSeparatorRow = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

function renderTable(c, rows) {
  const header = splitRow(rows[0]);
  const body = rows.slice(2).map(splitRow);
  const all = [header, ...body];
  const widths = header.map((_, i) => Math.max(...all.map((r) => displayWidth(stripMd(r[i] ?? '')))));
  const pad = (cell, i) => `${inline(c, cell)}${' '.repeat(Math.max(0, widths[i] - displayWidth(stripMd(cell))))}`;

  const out = [];
  out.push(c.bold(header.map((h, i) => pad(h, i)).join(' │ ')));
  out.push(c.dim(widths.map((w) => '─'.repeat(w)).join('─┼─')));
  for (const r of body) {
    const line = header.map((_, i) => pad(r[i] ?? '', i)).join(' │ ');
    const color = severityColor(c, r.join(' '));
    out.push(color ? color(line) : line);
  }
  return out;
}

/**
 * Render markdown for the terminal. Headings bold/cyan, tables aligned, and severity
 * emoji rows coloured (🔴 red, 🟡 yellow, 🟢 green).
 * @param {string} md
 * @param {import('chalk').ChalkInstance} [c] chalk instance (injectable for tests)
 */
export function renderMarkdown(md, c = chalk) {
  const lines = String(md).split('\n');
  const out = [];
  let section = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (/^\s*\|/.test(line) && i + 1 < lines.length && isSeparatorRow(lines[i + 1])) {
      const rows = [line];
      let j = i + 1;
      while (j < lines.length && /^\s*\|/.test(lines[j])) {
        rows.push(lines[j]);
        j += 1;
      }
      out.push(...renderTable(c, rows));
      i = j - 1;
      continue;
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      section = h[2];
      out.push(h[1].length <= 2 ? c.bold.cyan(h[2]) : c.bold(h[2]));
      continue;
    }

    const color = severityColor(c, line);
    let rendered = line.replace(/^(\s*)[-*]\s+/, '$1• ');
    if (/risk assessment/i.test(section) && /^\s*•/.test(rendered)) rendered = colorRiskWord(c, rendered);
    rendered = inline(c, rendered);
    if (/^\*Context:.*\*$/.test(line.trim())) rendered = c.dim(c.italic(line.trim().slice(1, -1)));
    out.push(color ? color(rendered) : rendered);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Emitters
// ---------------------------------------------------------------------------

/**
 * Deliver the summary to the requested targets (console, file, bitbucket), in that order.
 * @returns {Promise<{file?: string, comment?: object}>}
 */
export async function writeOutputs({ markdown, outputs, file, target = {}, creds, summaryType = 'plan', deps = {} }) {
  const result = {};

  if (outputs.includes('console')) {
    (deps.stdout ?? process.stdout).write(`${renderMarkdown(markdown, deps.chalk ?? chalk)}\n`);
  }

  if (outputs.includes('file')) {
    const dest = path.resolve(file || defaultOutputFile(target));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, `${markdown}\n`, 'utf8');
    logger.info(`Wrote summary to ${dest}`);
    result.file = dest;
  }

  if (outputs.includes('bitbucket')) {
    result.comment = await postPullRequestComment(target, creds, markdown, summaryType, deps);
  }

  return result;
}
