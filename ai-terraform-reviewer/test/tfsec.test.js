import test from 'node:test';
import assert from 'node:assert/strict';
import { mapSeverity, parseTfsec, unavailableTfsec } from '../src/tfsec.js';
import { parseTerraformPlan, relevantModuleKeys } from '../src/plan.js';
import { readJsonFixture } from './helpers.js';

const report = () => readJsonFixture('tfsec.json');

test('severity mapping: CRITICAL/HIGH -> critical, MEDIUM -> warning, LOW -> suggestion', () => {
  assert.equal(mapSeverity('CRITICAL'), 'critical');
  assert.equal(mapSeverity('HIGH'), 'critical');
  assert.equal(mapSeverity('medium'), 'warning');
  assert.equal(mapSeverity('LOW'), 'suggestion');
});

test('without scoping every finding is kept, most severe first', () => {
  const t = parseTfsec(report());
  assert.equal(t.available, true);
  assert.equal(t.findings.length, 5);
  assert.equal(t.scopedOutCount, 0);
  assert.deepEqual(t.counts, { critical: 2, warning: 1, suggestion: 2 });
  assert.equal(t.findings[0].severity, 'critical');
  assert.equal(t.findings.at(-1).severity, 'suggestion');
});

test('Terraform scoping drops findings in modules not touched by the plan', () => {
  const plan = parseTerraformPlan(readJsonFixture('terraform-plan.json'));
  const keys = relevantModuleKeys(plan.changes);
  const t = parseTfsec(report(), { relevantKeys: keys });

  assert.equal(t.scopedOutCount, 2); // modules/unrelated + ./terraform/modules/legacy
  assert.equal(t.findings.length, 3);
  const files = t.findings.map((f) => f.file);
  assert.ok(files.includes('terraform/modules/database/rds.tf'), 'relevant module kept');
  assert.ok(files.includes('terraform/main.tf'), 'non-module file kept');
  assert.ok(files.includes('terraform/security.tf'));
  assert.ok(!files.some((f) => f.includes('unrelated') || f.includes('legacy')));
  assert.deepEqual(t.counts, { critical: 1, warning: 1, suggestion: 1 });
});

test('empty relevant set scopes out every module finding but keeps root files', () => {
  const t = parseTfsec(report(), { relevantKeys: new Set() });
  assert.equal(t.scopedOutCount, 3);
  assert.equal(t.findings.length, 2);
});

test('no tfsec report -> unavailable', () => {
  assert.deepEqual(parseTfsec(null), unavailableTfsec());
  const u = unavailableTfsec();
  assert.equal(u.available, false);
  assert.equal(u.findings.length, 0);
});

test('tolerates null/empty results and bare arrays', () => {
  assert.equal(parseTfsec({ results: null }).findings.length, 0);
  assert.equal(parseTfsec({}).available, true);
  assert.equal(parseTfsec([{ severity: 'LOW', description: 'x', location: { filename: 'a.tf' } }]).findings.length, 1);
  assert.throws(() => parseTfsec({ results: 'nope' }), /array/);
});
