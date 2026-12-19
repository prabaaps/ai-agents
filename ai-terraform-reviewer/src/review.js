import fs from 'node:fs';
import { fetchPullRequest } from './bitbucket.js';
import { loadConfig, loadRules } from './config.js';
import { generateSummary } from './llm.js';
import { parseOutputs, writeOutputs } from './output.js';
import { parsePlanText } from './planFormat.js';
import { relevantModuleKeys } from './plan.js';
import { buildPrompt } from './promptBudget.js';
import { logger } from './logger.js';
import { parseTfsec, unavailableTfsec } from './tfsec.js';

export const SUMMARY_TYPES = ['plan', 'apply'];

function readFileOrThrow(file, label) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${label} "${file}": ${err.code === 'ENOENT' ? 'file not found' : err.message}`);
  }
}

/** Validate options and resolve the Bitbucket target when `-o` includes bitbucket. */
export function resolveTarget(opts, config, outputs) {
  const target = {
    workspace: opts.workspace || config.bitbucket.workspace,
    repo: opts.repo,
    pr: opts.pr,
  };
  if (outputs.includes('bitbucket')) {
    const missing = [];
    if (!target.workspace) missing.push('workspace (-w or BITBUCKET_WORKSPACE)');
    if (!target.repo) missing.push('repo (-r)');
    if (target.pr === undefined || target.pr === null) missing.push('pull request (-p)');
    if (missing.length) throw new Error(`Posting to Bitbucket requires: ${missing.join(', ')}`);
    if (!config.bitbucket.username || !config.bitbucket.apiToken) {
      throw new Error('Posting to Bitbucket requires BITBUCKET_USERNAME and BITBUCKET_API_TOKEN');
    }
  }
  return target;
}

/**
 * Run a review end to end. Throws on any error (the CLI maps that to exit code 1).
 * @param {object} opts CLI options (camelCase)
 * @param {{config?: object, rules?: object, deps?: object}} [env] injectable for tests
 */
export async function runReview(opts, { config = loadConfig(), rules = loadRules(), deps = {} } = {}) {
  const summaryType = opts.summaryType ?? 'plan';
  if (!SUMMARY_TYPES.includes(summaryType)) {
    throw new Error(`Unknown --summary-type "${summaryType}" (expected plan or apply)`);
  }
  const outputs = parseOutputs(opts.output ?? 'console');
  const target = resolveTarget(opts, config, outputs);
  const creds = config.bitbucket;

  // 1. Parse the plan.
  const parsed = parsePlanText(readFileOrThrow(opts.planFile, 'plan file'), { format: opts.planFormat ?? 'auto', rules });
  const { stats } = parsed;
  logger.info(
    `Parsed ${parsed.format} plan: ${stats.create} create, ${stats.update} update, ${stats.replace} replace, ${stats.delete} delete, ${stats.noop} no-op`,
  );

  // 2. Optional inputs.
  const diffText = opts.diffFile ? readFileOrThrow(opts.diffFile, 'diff file') : undefined;
  const applyText = opts.applyFile ? readFileOrThrow(opts.applyFile, 'apply file') : undefined;

  let tfsec = unavailableTfsec();
  if (opts.tfsecFile) {
    let report;
    try {
      report = JSON.parse(readFileOrThrow(opts.tfsecFile, 'tfsec file'));
    } catch (err) {
      if (err.message.startsWith('Cannot read')) throw err;
      throw new Error(`tfsec file is not valid JSON: ${err.message}`);
    }
    tfsec = parseTfsec(report, { relevantKeys: parsed.format === 'terraform' ? relevantModuleKeys(parsed.changes) : null });
    if (tfsec.scopedOutCount) logger.info(`tfsec: scoped out ${tfsec.scopedOutCount} finding(s) in unrelated modules`);
  }

  // 3. PR metadata is best-effort.
  let prMeta = null;
  if (target.workspace && target.repo && target.pr && creds.username && creds.apiToken) {
    try {
      prMeta = await fetchPullRequest(target, creds, deps);
    } catch (err) {
      logger.warn(`Could not fetch PR metadata, continuing without it: ${err.message}`);
    }
  }

  // 4. Prompt within budget, then the LLM.
  const prompt = buildPrompt({ parsed, summaryType, diffText, applyText, tfsec, prMeta, rules }, deps.budget);
  logger.info(`Prompt level "${prompt.level}" (~${prompt.estimatedTokens} input tokens)`);

  const llm = await generateSummary(prompt, config, rules, deps);
  if (llm.usage?.inputTokens) {
    logger.info(`Tokens: ${llm.usage.inputTokens} in / ${llm.usage.outputTokens ?? '?'} out`);
  }

  // 5. Deliver.
  const delivered = await writeOutputs({
    markdown: llm.text,
    outputs,
    file: opts.outputFile,
    target,
    creds,
    summaryType,
    deps,
  });

  return { markdown: llm.text, promptLevel: prompt.level, parsed, tfsec, ...delivered };
}
