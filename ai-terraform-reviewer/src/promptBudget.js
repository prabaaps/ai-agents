import { buildSystemPrompt, buildCountsLine } from './prompts.js';
import { truncate } from './util.js';

export const INPUT_TOKEN_CAP = 180_000;
export const CHARS_PER_TOKEN = 3.5;

export const estimateTokens = (text) => Math.ceil((text?.length ?? 0) / CHARS_PER_TOKEN);

/**
 * Degradation ladder. The first level whose prompt fits the cap wins.
 * Any level except `full` switches on the compact-output system-prompt addendum.
 */
export const LEVELS = [
  { name: 'full', valueChars: 1500, diffChars: 40_000, applyChars: 20_000, tfsecMax: 100, prDescription: true, compact: false },
  { name: 'compact-values', valueChars: 400, diffChars: 20_000, applyChars: 8_000, tfsecMax: 25, prDescription: false, compact: true },
  { name: 'relevant-diff', valueChars: 400, diffChars: 12_000, relevantDiff: true, applyChars: 0, tfsecMax: 25, prDescription: false, compact: true },
  { name: 'structured-only', structuredOnly: true, diffChars: 0, applyChars: 0, tfsecMax: 0, prDescription: false, compact: true },
];

const FENCE = '````';

// ---------------------------------------------------------------------------
// Relevant-diff filtering
// ---------------------------------------------------------------------------

const DELTA_LINE = /^\s*(?:\[[+~-]\]|[+~-])/;
const SENSITIVE_AREA =
  /(iam|policy|policies|assume_?role|permissions?_?boundary|security_?group|ingress|egress|cidr|user_?data|environment|ipPermissions|AWS::IAM)/i;
const GENERIC_PROPS = new Set(['id', 'arn', 'name', 'tags', 'tags_all', 'type', 'description']);
const CONTEXT_LINES = 8;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Keep only diff lines that mention a changed address / property, or that are IAM / SG /
 * UserData / Environment deltas, plus +/-8 lines of context, capped at `maxChars`.
 */
export function filterRelevantDiff(diffText, changes = [], maxChars = 12_000) {
  const lines = String(diffText ?? '').split('\n');

  const needles = new Set();
  const propNames = new Set();
  for (const c of changes) {
    if (c.action === 'noop') continue;
    if (c.address) needles.add(c.address);
    if (c.type && c.name) needles.add(`${c.type}.${c.name}`);
    for (const p of Object.keys(c.changedProperties ?? {})) {
      if (p.length >= 3 && !GENERIC_PROPS.has(p.toLowerCase())) propNames.add(p);
    }
  }
  const needleList = [...needles];
  const propRe = propNames.size
    ? new RegExp(`(?:^|[^A-Za-z0-9_])(?:${[...propNames].slice(0, 500).map(escapeRe).join('|')})(?:[^A-Za-z0-9_]|$)`)
    : null;

  const keep = new Array(lines.length).fill(false);
  let matched = 0;
  lines.forEach((line, i) => {
    const hit =
      needleList.some((n) => line.includes(n)) || (propRe && propRe.test(line)) || (DELTA_LINE.test(line) && SENSITIVE_AREA.test(line));
    if (!hit) return;
    matched += 1;
    for (let j = Math.max(0, i - CONTEXT_LINES); j <= Math.min(lines.length - 1, i + CONTEXT_LINES); j += 1) keep[j] = true;
  });

  if (matched === 0) {
    return { text: truncate(lines.join('\n'), maxChars), matched: 0, fallback: true };
  }

  const out = [];
  let gap = false;
  lines.forEach((line, i) => {
    if (keep[i]) {
      if (gap && out.length) out.push('⋯');
      out.push(line);
      gap = false;
    } else {
      gap = true;
    }
  });
  return { text: truncate(out.join('\n'), maxChars), matched, fallback: false };
}

// ---------------------------------------------------------------------------
// Section rendering
// ---------------------------------------------------------------------------

/** Reduce a parsed change to what the given level allows. */
export function slimChange(change, level) {
  if (level.structuredOnly) {
    const out = {
      address: change.address,
      type: change.type,
      action: change.action,
      isStateful: change.isStateful,
      changedPropertyNames: Object.keys(change.changedProperties ?? {}),
    };
    if (change.moduleAddress) out.moduleAddress = change.moduleAddress;
    if (change.actionReason) out.actionReason = change.actionReason;
    if (change.replacePaths) out.replacePaths = change.replacePaths;
    return out;
  }

  const out = { ...change };
  if (level.name !== 'full') {
    delete out.afterUnknown;
    delete out.providerName;
    delete out.mode;
  }
  const props = {};
  for (const [k, v] of Object.entries(change.changedProperties ?? {})) {
    const p = { ...v };
    if (typeof p.before === 'string') p.before = truncate(p.before, level.valueChars);
    if (typeof p.after === 'string') p.after = truncate(p.after, level.valueChars);
    props[k] = p;
  }
  out.changedProperties = props;
  if (level.name === 'full' && out.afterUnknown) {
    const s = JSON.stringify(out.afterUnknown);
    if (s.length > level.valueChars) out.afterUnknown = truncate(s, level.valueChars);
  }
  return out;
}

const jsonLines = (items) => `[\n${items.map((i) => `  ${JSON.stringify(i)}`).join(',\n')}\n]`;

function prSection(prMeta, level) {
  if (!prMeta) return null;
  const lines = ['## PR Metadata'];
  if (prMeta.title) lines.push(`- Title: ${prMeta.title}`);
  if (prMeta.author) lines.push(`- Author: ${prMeta.author}`);
  if (prMeta.sourceBranch || prMeta.destinationBranch) {
    lines.push(`- Branches: ${prMeta.sourceBranch ?? '?'} → ${prMeta.destinationBranch ?? '?'}`);
  }
  if (prMeta.state) lines.push(`- State: ${prMeta.state}`);
  if (level.prDescription && prMeta.description) {
    lines.push(`- Description:\n${truncate(String(prMeta.description), 3000)}`);
  }
  return lines.join('\n');
}

function deploymentSection(ctx) {
  const { parsed, summaryType, prMeta } = ctx;
  const m = parsed.metadata ?? {};
  const lines = ['## Deployment Metadata', `- Summary type: ${summaryType}`, `- Input format: ${parsed.format}`];
  if (parsed.format === 'terraform') {
    if (m.terraformVersion) lines.push(`- Terraform version: ${m.terraformVersion}`);
    if (m.formatVersion) lines.push(`- Plan format version: ${m.formatVersion}`);
  } else {
    for (const [label, key] of [
      ['Stack', 'stackName'],
      ['Change set', 'changeSetName'],
      ['Status', 'status'],
      ['Execution status', 'executionStatus'],
      ['Status reason', 'statusReason'],
      ['Description', 'description'],
    ]) {
      if (m[key]) lines.push(`- ${label}: ${m[key]}`);
    }
    if (Array.isArray(m.tags) && m.tags.length) {
      lines.push(`- Tags: ${m.tags.map((t) => `${t.Key}=${t.Value}`).join(', ')}`);
    }
  }
  if (prMeta?.sourceBranch) lines.push(`- Source branch: ${prMeta.sourceBranch}`);
  if (prMeta?.destinationBranch) lines.push(`- Destination branch: ${prMeta.destinationBranch}`);
  return lines.join('\n');
}

function statsSection(ctx) {
  const { stats } = ctx.parsed;
  return [
    '## Resource Change Stats (authoritative)',
    `- create: ${stats.create}`,
    `- update: ${stats.update}`,
    `- delete: ${stats.delete}`,
    `- replace: ${stats.replace}`,
    `- noop (ignore): ${stats.noop}`,
    '',
    'Emit this counts line verbatim as the first line of your reply:',
    buildCountsLine(stats, ctx.summaryType),
  ].join('\n');
}

function tfsecSection(ctx, level) {
  const t = ctx.tfsec;
  if (!t || !t.available) {
    return [
      '## tfsec Findings',
      'UNAVAILABLE — no tfsec report was provided. Do NOT invent, infer, or imply any security scan findings; say that no scan results were available if relevant.',
    ].join('\n');
  }
  if (level.tfsecMax === 0) {
    return [
      '## tfsec Findings',
      `OMITTED to fit the context budget (${t.findings.length} finding(s) in scope). Do NOT invent or guess findings; say that scan results were not included.`,
    ].join('\n');
  }
  const shown = t.findings.slice(0, level.tfsecMax);
  const lines = [
    '## tfsec Findings',
    `Counts in scope — critical: ${t.counts.critical}, warning: ${t.counts.warning}, suggestion: ${t.counts.suggestion}.`,
  ];
  if (t.scopedOutCount > 0) {
    lines.push(`${t.scopedOutCount} finding(s) in modules unrelated to this change were scoped out.`);
  }
  if (shown.length < t.findings.length) {
    lines.push(`Showing the ${shown.length} most severe of ${t.findings.length}.`);
  }
  if (shown.length === 0) lines.push('No findings in scope.');
  for (const f of shown) {
    const where = f.file ? `${f.file}${f.startLine ? `:${f.startLine}` : ''}` : '';
    lines.push(`- [${f.severity}] ${f.ruleId ?? ''} ${f.resource ? `· ${f.resource} ` : ''}${where ? `· ${where} ` : ''}— ${f.description}`.replace(/\s+/g, ' '));
  }
  return lines.join('\n');
}

function rulesSection(rules) {
  if (!rules) return null;
  const lines = [];
  if (rules.ignore_paths?.length) {
    lines.push(
      `- Resources matching these patterns are excluded from the stats and change data: ${rules.ignore_paths.join(', ')}. Do not report on them even if they appear in the diff or apply output.`,
    );
  }
  if (rules.critical_resource_types?.length) lines.push(`- Treated as critical/stateful: ${rules.critical_resource_types.join(', ')}`);
  if (!lines.length) return null;
  return ['## Repository Rules', ...lines].join('\n');
}

function diffSection(ctx, level) {
  const text = ctx.diffText;
  if (!text) return null;
  if (!level.diffChars) {
    return '## Readable Diff\nOMITTED to fit the context budget. Rely on the structured change data only.';
  }
  let body;
  let note = '';
  if (level.relevantDiff) {
    const r = filterRelevantDiff(text, ctx.parsed.changes, level.diffChars);
    body = r.text;
    note = r.fallback
      ? ' (no lines matched the changed resources; showing the start of the diff)'
      : ' (filtered to lines relevant to the changes, with context; "⋯" marks omitted lines)';
  } else {
    body = truncate(text, level.diffChars);
  }
  return `## Readable Diff${note}\n${FENCE}diff\n${body}\n${FENCE}`;
}

function applySection(ctx, level) {
  const text = ctx.applyText;
  if (!text) return null;
  if (!level.applyChars) {
    return '## Apply Output\nOMITTED to fit the context budget. Do not state apply results beyond what the stats show, and say the apply output was not available.';
  }
  return `## Apply Output\n${FENCE}\n${truncate(text, level.applyChars)}\n${FENCE}`;
}

/** Render the user prompt for a level. */
export function renderUserPrompt(ctx, level) {
  const { parsed } = ctx;
  const active = parsed.changes.filter((c) => c.action !== 'noop').map((c) => slimChange(c, level));
  const highRisk = parsed.highRiskChanges.map((c) => ({
    address: c.address,
    type: c.type,
    action: c.action,
    ...(c.actionReason ? { actionReason: c.actionReason } : {}),
    ...(c.replacePaths ? { replacePaths: c.replacePaths } : {}),
  }));

  const sections = [
    prSection(ctx.prMeta, level),
    deploymentSection(ctx),
    statsSection(ctx),
    `## Changes (non-noop)\n${active.length ? jsonLines(active) : 'None.'}`,
    `## High-Risk Changes (destructive AND stateful)\n${highRisk.length ? jsonLines(highRisk) : 'None.'}`,
    diffSection(ctx, level),
    applySection(ctx, level),
    tfsecSection(ctx, level),
    rulesSection(ctx.rules),
  ];
  return sections.filter(Boolean).join('\n\n');
}

function assemble(ctx, level) {
  const system = buildSystemPrompt({
    format: ctx.parsed.format,
    summaryType: ctx.summaryType,
    compact: level.compact,
    customInstructions: ctx.rules?.custom_instructions,
  });
  const user = renderUserPrompt(ctx, level);
  return { level: level.name, compact: level.compact, system, user, estimatedTokens: estimateTokens(system) + estimateTokens(user) };
}

/**
 * Build the system + user prompt, degrading through LEVELS until the estimate fits `cap`.
 * Falls back to a hard truncate of the structured-only prompt.
 */
export function buildPrompt(ctx, { cap = INPUT_TOKEN_CAP } = {}) {
  let last;
  for (const level of LEVELS) {
    last = assemble(ctx, level);
    if (last.estimatedTokens <= cap) return last;
  }

  const note = '\n\n[Input hard-truncated to fit the context budget. Say so under "Warnings and Uncertainties".]';
  const maxUserChars = Math.max(2000, Math.floor(cap * CHARS_PER_TOKEN) - last.system.length - note.length);
  const user = `${last.user.slice(0, maxUserChars)}${note}`;
  return {
    level: 'hard-truncate',
    compact: true,
    system: last.system,
    user,
    estimatedTokens: estimateTokens(last.system) + estimateTokens(user),
  };
}
