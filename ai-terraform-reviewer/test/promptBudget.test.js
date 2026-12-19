import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHARS_PER_TOKEN,
  INPUT_TOKEN_CAP,
  LEVELS,
  buildPrompt,
  estimateTokens,
  filterRelevantDiff,
} from '../src/promptBudget.js';
import { buildCountsLine, buildSystemPrompt } from '../src/prompts.js';
import { parseTerraformPlan, relevantModuleKeys } from '../src/plan.js';
import { parseCfnChangeSet } from '../src/cfnChangeset.js';
import { parseTfsec, unavailableTfsec } from '../src/tfsec.js';
import { readFixture, readJsonFixture } from './helpers.js';

function tfCtx(extra = {}) {
  const parsed = { format: 'terraform', ...parseTerraformPlan(readJsonFixture('terraform-plan.json')) };
  return {
    parsed,
    summaryType: 'plan',
    diffText: readFixture('terraform-diff.txt'),
    applyText: undefined,
    tfsec: parseTfsec(readJsonFixture('tfsec.json'), { relevantKeys: relevantModuleKeys(parsed.changes) }),
    prMeta: {
      title: 'Upgrade database to Postgres 15',
      author: 'Prabhakaran',
      sourceBranch: 'feature/pg15',
      destinationBranch: 'main',
      state: 'OPEN',
      description: 'Bumps engine version.',
    },
    rules: { ignore_paths: [], critical_resource_types: [], custom_instructions: null },
    ...extra,
  };
}

/** Big, mostly irrelevant diff that still mentions the changed resources. */
function bigDiff() {
  const noise = Array.from({ length: 6000 }, (_, i) => `        unrelated_attribute_${i} = "value-${i}"`).join('\n');
  return `${readFixture('terraform-diff.txt')}\n${noise}\n`;
}

test('constants match the spec', () => {
  assert.equal(INPUT_TOKEN_CAP, 180_000);
  assert.equal(CHARS_PER_TOKEN, 3.5);
  assert.equal(estimateTokens('x'.repeat(350)), 100);
  assert.equal(estimateTokens('x'.repeat(351)), 101);
  assert.deepEqual(
    LEVELS.map((l) => l.name),
    ['full', 'compact-values', 'relevant-diff', 'structured-only'],
  );
});

test('level parameters follow the spec', () => {
  const [full, compact, relevant, structured] = LEVELS;
  assert.deepEqual(
    [full.valueChars, full.diffChars, full.applyChars, full.tfsecMax, full.prDescription, full.compact],
    [1500, 40_000, 20_000, 100, true, false],
  );
  assert.deepEqual(
    [compact.valueChars, compact.diffChars, compact.applyChars, compact.tfsecMax, compact.prDescription, compact.compact],
    [400, 20_000, 8_000, 25, false, true],
  );
  assert.equal(relevant.diffChars, 12_000);
  assert.equal(relevant.applyChars, 0);
  assert.equal(relevant.relevantDiff, true);
  assert.equal(structured.structuredOnly, true);
  assert.equal(structured.compact, true);
});

test('small input uses the full level with all sections in order', () => {
  const p = buildPrompt(tfCtx({ applyText: readFixture('apply-output.txt'), rules: { ignore_paths: ['aws_x.*'], custom_instructions: null } }));
  assert.equal(p.level, 'full');
  assert.equal(p.compact, false);
  assert.ok(!p.system.includes('Compact output mode'));
  assert.ok(p.estimatedTokens < INPUT_TOKEN_CAP);

  const order = [
    '## PR Metadata',
    '## Deployment Metadata',
    '## Resource Change Stats (authoritative)',
    '## Changes (non-noop)',
    '## High-Risk Changes',
    '## Readable Diff',
    '## Apply Output',
    '## tfsec Findings',
    '## Repository Rules',
  ].map((h) => p.user.indexOf(h));
  assert.ok(order.every((i) => i >= 0), `all sections present: ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'sections are in spec order');
  assert.match(p.user, /Description:\nBumps engine version\./, 'full level includes the PR description');
  assert.match(p.user, /Terraform version: 1\.9\.5/);
});

test('stats are authoritative and the counts line is precomputed', () => {
  const { user } = buildPrompt(tfCtx());
  assert.match(user, /authoritative/);
  assert.match(user, /- create: 1\n- update: 3\n- delete: 1\n- replace: 1\n- noop \(ignore\): 2/);
  assert.ok(user.includes('**Resources to Add:** 1 **Resources to Change:** 3 **Resources to Destroy:** 2'));
  assert.equal(
    buildCountsLine({ create: 2, update: 3, delete: 1, replace: 1 }, 'apply'),
    '**Resources Added:** 2 **Resources Changed:** 3 **Resources Destroyed:** 2',
  );
});

test('no-op resources and secrets never reach the prompt', () => {
  const { user } = buildPrompt(tfCtx());
  assert.ok(!user.includes('aws_iam_role.app'));
  assert.ok(!user.includes('data.aws_caller_identity'));
  assert.ok(!user.includes('old-secret') && !user.includes('new-secret'));
  assert.match(user, /High-Risk Changes[^\n]*\n\[/);
  assert.match(user, /"address":"module\.database\.aws_db_instance\.primary"/);
});

test('missing tfsec report is marked unavailable with an explicit do-not-invent instruction', () => {
  const { user } = buildPrompt(tfCtx({ tfsec: unavailableTfsec() }));
  assert.match(user, /## tfsec Findings\nUNAVAILABLE/);
  assert.match(user, /Do NOT invent/);
});

test('scoped-out tfsec findings are reported by count only', () => {
  const { user } = buildPrompt(tfCtx());
  assert.match(user, /2 finding\(s\) in modules unrelated to this change were scoped out/);
  assert.ok(!user.includes('terraform/modules/unrelated'));
  assert.match(user, /\[critical\] aws-rds-encrypt-instance-storage-data/);
});

test('PR metadata is optional', () => {
  const { user } = buildPrompt(tfCtx({ prMeta: null }));
  assert.ok(!user.includes('## PR Metadata'));
  assert.ok(user.includes('## Deployment Metadata'));
});

test('degrades full -> compact-values -> relevant-diff -> structured-only -> hard-truncate', () => {
  const ctx = tfCtx({ diffText: bigDiff(), applyText: 'apply line\n'.repeat(5000) });

  const full = buildPrompt(ctx);
  assert.equal(full.level, 'full');

  const compact = buildPrompt(ctx, { cap: full.estimatedTokens - 1 });
  assert.equal(compact.level, 'compact-values');
  assert.equal(compact.compact, true);
  assert.match(compact.system, /Compact output mode/);
  assert.ok(compact.estimatedTokens < full.estimatedTokens);
  assert.ok(!compact.user.includes('Bumps engine version'), 'no PR description when compact');

  const relevant = buildPrompt(ctx, { cap: compact.estimatedTokens - 1 });
  assert.equal(relevant.level, 'relevant-diff');
  assert.match(relevant.user, /filtered to lines relevant/);
  assert.match(relevant.user, /## Apply Output\nOMITTED/);
  assert.ok(!relevant.user.includes('unrelated_attribute_5000'));

  const structured = buildPrompt(ctx, { cap: relevant.estimatedTokens - 1 });
  assert.equal(structured.level, 'structured-only');
  assert.match(structured.user, /## Readable Diff\nOMITTED/);
  assert.match(structured.user, /## tfsec Findings\nOMITTED/);
  assert.match(structured.user, /"changedPropertyNames":\["ingress"\]/);
  assert.ok(!structured.user.includes('"before"'), 'no property values at structured-only');

  const hard = buildPrompt(ctx, { cap: 1500 });
  assert.equal(hard.level, 'hard-truncate');
  assert.match(hard.user, /hard-truncated/);
  assert.ok(hard.user.length < structured.user.length + 300);
  assert.match(hard.user, /\*\*Resources to Add:\*\*|## Resource Change Stats/, 'stats survive truncation');
});

test('compact levels shrink value truncation (1500 -> 400 chars)', () => {
  const parsed = { format: 'terraform', ...parseTerraformPlan(readJsonFixture('terraform-plan.json')) };
  const sg = parsed.changes.find((c) => c.address === 'aws_security_group.web');
  sg.changedProperties.description = { before: 'a'.repeat(1900), after: 'b'.repeat(1900) };

  const full = buildPrompt(tfCtx({ parsed }));
  assert.ok(full.user.includes('a'.repeat(1500)) && !full.user.includes('a'.repeat(1501)));

  const compact = buildPrompt(tfCtx({ parsed }), { cap: full.estimatedTokens - 1 });
  assert.equal(compact.level, 'compact-values');
  assert.ok(compact.user.includes('a'.repeat(400)) && !compact.user.includes('a'.repeat(401)));
});

test('full level truncates the diff at 40k chars', () => {
  const ctx = tfCtx({ diffText: `HEAD\n${'z'.repeat(60_000)}` });
  const { user, level } = buildPrompt(ctx);
  assert.equal(level, 'full');
  assert.ok(user.includes('z'.repeat(39_000)));
  assert.ok(!user.includes('z'.repeat(40_001)));
});

test('filterRelevantDiff keeps matches with +/-8 lines of context and caps size', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `noise ${i}`);
  lines[50] = '  # aws_security_group.web will be updated in-place';
  const changes = [{ action: 'update', address: 'aws_security_group.web', type: 'aws_security_group', name: 'web', changedProperties: {} }];
  const { text, matched } = filterRelevantDiff(lines.join('\n'), changes, 12_000);
  assert.equal(matched, 1);
  assert.ok(text.includes('noise 42') && text.includes('noise 58'));
  assert.ok(!text.includes('noise 41') && !text.includes('noise 59'));
  assert.ok(!text.includes('noise 0\n'));

  assert.ok(filterRelevantDiff(lines.join('\n'), changes, 50).text.length < 120, 'respects maxChars');
});

test('filterRelevantDiff keeps IAM / SG / UserData / Environment deltas and matches changed properties', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `noise ${i}`);
  lines[20] = '      + policy = jsonencode({ Statement = [] })';
  lines[60] = '      ~ user_data = "old" -> "new"';
  lines[100] = '      ~ Environment = { Variables = {} }';
  lines[140] = '      ~ instance_class = "db.t3.medium" -> "db.r6g.large"';
  lines[180] = '        policy mentioned but not a delta';
  const changes = [{ action: 'update', address: 'x.y', type: 'x', name: 'y', changedProperties: { instance_class: {}, id: {} } }];
  const { text, matched } = filterRelevantDiff(lines.join('\n'), changes);
  assert.equal(matched, 4, 'unchanged "policy" line is not a delta; generic "id" is ignored');
  for (const l of [lines[20], lines[60], lines[100], lines[140]]) assert.ok(text.includes(l));
  assert.ok(!text.includes(lines[180]));
  assert.ok(text.includes('⋯'));
});

test('no matching diff lines falls back to the start of the diff', () => {
  const r = filterRelevantDiff('alpha\nbeta\ngamma', [{ action: 'update', address: 'nope', changedProperties: {} }]);
  assert.equal(r.fallback, true);
  assert.equal(r.text, 'alpha\nbeta\ngamma');
});

test('system prompt: rules, section order, addenda', () => {
  const base = buildSystemPrompt({ format: 'terraform' });
  for (const needle of [
    'change advisory board',
    'Ground every statement',
    'Ignore no-op',
    'authoritative',
    'Do NOT wrap',
    'Permissions and Security Changes',
    'Operational Impact',
    'Replacement and Destruction Analysis',
    'Overall Risk Assessment',
    'Warnings and Uncertainties',
    'Recommended Post-Deployment Validation',
    'Apply Result',
    'Context:',
    '🔴',
    '🟡',
    '🟢',
    'Infrastructure Impact',
  ]) {
    assert.ok(base.includes(needle), `system prompt mentions "${needle}"`);
  }
  const idx = ['Permissions and Security Changes', 'Operational Impact', 'Replacement and Destruction Analysis', 'Overall Risk Assessment', 'Warnings and Uncertainties', 'Recommended Post-Deployment Validation', 'Apply Result'].map((h) => base.indexOf(`## ${h}`));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b));

  assert.match(base, /Terraform input notes/);
  assert.ok(!base.includes('CloudFormation / CDK input notes'));
  assert.ok(!base.includes('Apply summary mode'));
  assert.ok(!base.includes('Compact output mode'));

  const cfn = buildSystemPrompt({ format: 'cfn-changeset' });
  assert.match(cfn, /CloudFormation \/ CDK input notes/);
  assert.ok(!cfn.includes('Terraform input notes'));

  const apply = buildSystemPrompt({ summaryType: 'apply' });
  assert.match(apply, /past tense/);
  assert.match(apply, /Resources Added/);

  const custom = buildSystemPrompt({ compact: true, customInstructions: 'Always call out cost impact.' });
  assert.match(custom, /Compact output mode/);
  assert.match(custom, /Always call out cost impact\./);
});

test('CFN prompts use the CFN note and metadata', () => {
  const parsed = { format: 'cfn-changeset', ...parseCfnChangeSet(readJsonFixture('cfn-changeset.json')) };
  const p = buildPrompt({
    parsed,
    summaryType: 'plan',
    diffText: undefined,
    applyText: undefined,
    tfsec: unavailableTfsec(),
    prMeta: null,
    rules: { custom_instructions: 'Mention the stack owner.' },
  });
  assert.match(p.system, /CloudFormation \/ CDK input notes/);
  assert.match(p.system, /Mention the stack owner\./);
  assert.match(p.user, /Stack: app-stack/);
  assert.match(p.user, /Change set: release-2026-12-19/);
  assert.match(p.user, /Execution status: AVAILABLE/);
  assert.match(p.user, /Tags: env=prod/);
  assert.match(p.user, /\*\*Resources to Add:\*\* 1 \*\*Resources to Change:\*\* 1 \*\*Resources to Destroy:\*\* 3/);
  assert.ok(!p.user.includes('## Readable Diff'));
  assert.ok(!p.user.includes('"address":"Ping"'), 'no-op change omitted');
});
