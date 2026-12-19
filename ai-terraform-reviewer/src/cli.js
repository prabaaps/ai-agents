#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Command, InvalidArgumentError, Option } from 'commander';
import { logger } from './logger.js';
import { runReview } from './review.js';

function parsePositiveInt(value) {
  const n = Number(value);
  if (!/^\d+$/.test(String(value).trim()) || !Number.isSafeInteger(n) || n <= 0) {
    throw new InvalidArgumentError('must be a positive integer');
  }
  return n;
}

export function buildProgram(run = runReview) {
  const program = new Command();
  program.name('ai-terraform-reviewer').description('Summarize infrastructure plans with an LLM and post the result to a Bitbucket Cloud PR');

  program
    .command('review')
    .description('Summarize a Terraform plan or CloudFormation change set')
    .requiredOption('--plan-file <path>', '`terraform show -json` output or `aws cloudformation describe-change-set` output')
    .addOption(
      new Option('--plan-format <format>', 'plan format (auto: resource_changes → terraform, Changes/ChangeSetName → cfn)')
        .choices(['terraform', 'cfn-changeset', 'auto'])
        .default('auto'),
    )
    .addOption(new Option('--summary-type <type>', 'summarize the plan or the applied result').choices(['plan', 'apply']).default('plan'))
    .option('--diff-file <path>', 'readable `terraform show` / `cdk diff` output')
    .option('--apply-file <path>', 'apply output')
    .option('--tfsec-file <path>', 'tfsec JSON report')
    .option('-w, --workspace <workspace>', 'Bitbucket workspace (or BITBUCKET_WORKSPACE)')
    .option('-r, --repo <repo>', 'Bitbucket repository slug')
    .option('-p, --pr <id>', 'pull request id', parsePositiveInt)
    .option('-o, --output <targets>', 'comma-separated: console,file,bitbucket', 'console')
    .option('-f, --output-file <path>', 'output file (default tf-summary-<ws>-<repo>-pr<id>.md or tf-summary-local.md)')
    .action(async (opts) => {
      try {
        await run(opts);
      } catch (err) {
        logger.error(err.message);
        process.exitCode = 1;
      }
    });

  return program;
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  buildProgram()
    .parseAsync(process.argv)
    .catch((err) => {
      logger.error(err.message);
      process.exitCode = 1;
    });
}
