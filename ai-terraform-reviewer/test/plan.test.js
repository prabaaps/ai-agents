import test from 'node:test';
import assert from 'node:assert/strict';
import { bucketAction, isStatefulType, parseTerraformPlan, redactSensitive, relevantModuleKeys } from '../src/plan.js';
import { detectPlanFormat, parsePlanText } from '../src/planFormat.js';
import { globToRegExp } from '../src/util.js';
import { readFixture, readJsonFixture } from './helpers.js';

const plan = () => readJsonFixture('terraform-plan.json');

test('bucketAction maps Terraform action arrays', () => {
  assert.equal(bucketAction([]), 'noop');
  assert.equal(bucketAction(['no-op']), 'noop');
  assert.equal(bucketAction(['read']), 'noop');
  assert.equal(bucketAction(['create']), 'create');
  assert.equal(bucketAction(['update']), 'update');
  assert.equal(bucketAction(['delete']), 'delete');
  assert.equal(bucketAction(['delete', 'create']), 'replace');
  assert.equal(bucketAction(['create', 'delete']), 'replace');
});

test('parseTerraformPlan computes stats and metadata', () => {
  const r = parseTerraformPlan(plan());
  assert.deepEqual(r.stats, { create: 1, update: 3, delete: 1, replace: 1, noop: 2 });
  assert.deepEqual(r.metadata, { terraformVersion: '1.9.5', formatVersion: '1.2' });
  assert.equal(r.changes.length, 8);
});

test('high-risk changes are destructive AND stateful', () => {
  const r = parseTerraformPlan(plan());
  assert.deepEqual(
    r.highRiskChanges.map((c) => c.address).sort(),
    ['aws_dynamodb_table.sessions', 'module.database.aws_db_instance.primary'],
  );
  // stateful but only created -> not high risk; destructive but stateless -> not high risk
  assert.ok(r.changes.find((c) => c.address === 'aws_s3_bucket.logs').isStateful);
  assert.ok(!r.highRiskChanges.some((c) => c.address === 'aws_s3_bucket.logs'));
});

test('ignore_paths skips matching addresses (glob * matches dots, anchored)', () => {
  const r = parseTerraformPlan(plan(), { ignore_paths: ['aws_cloudwatch_log_group.*'] });
  assert.equal(r.stats.update, 2);
  assert.ok(!r.changes.some((c) => c.type === 'aws_cloudwatch_log_group'));

  const mod = parseTerraformPlan(plan(), { ignore_paths: ['module.network*'] });
  assert.ok(!mod.changes.some((c) => c.address.startsWith('module.network')));

  assert.ok(globToRegExp('aws_*.web').test('aws_security_group.web'));
  assert.ok(!globToRegExp('aws_*').test('xaws_s3_bucket'), 'anchored at start');
  assert.ok(!globToRegExp('*.web').test('aws_security_group.web2'), 'anchored at end');
  assert.ok(globToRegExp('a.b').test('a.b'));
  assert.ok(!globToRegExp('a.b').test('aXb'), 'only * is a wildcard');
});

test('critical_resource_types marks extra types stateful', () => {
  assert.equal(isStatefulType('aws_subnet'), false);
  assert.equal(isStatefulType('aws_subnet', ['aws_subnet']), true);
  assert.equal(isStatefulType('aws_fsx_lustre_file_system'), true);
  assert.equal(isStatefulType('aws_fsx_windows_file_system'), true);
  const r = parseTerraformPlan(plan(), { critical_resource_types: ['aws_security_group'] });
  assert.ok(r.changes.find((c) => c.address === 'aws_security_group.web').isStateful);
});

test('changedProperties holds top-level before/after deltas only', () => {
  const r = parseTerraformPlan(plan());
  const sg = r.changes.find((c) => c.address === 'aws_security_group.web');
  assert.deepEqual(Object.keys(sg.changedProperties), ['ingress']);
  assert.match(sg.changedProperties.ingress.before, /10\.0\.0\.0\/16/);
  assert.match(sg.changedProperties.ingress.after, /0\.0\.0\.0\/0/);

  const created = r.changes.find((c) => c.address === 'aws_s3_bucket.logs');
  assert.equal(created.changedProperties.bucket.before, undefined);
  assert.equal(created.changedProperties.bucket.after, 'acme-logs-prod');
  assert.equal(created.changedProperties.arn.after, '(known after apply)');

  const deleted = r.changes.find((c) => c.address === 'aws_dynamodb_table.sessions');
  assert.equal(deleted.changedProperties.hash_key.before, 'id');
  assert.equal(deleted.changedProperties.hash_key.after, undefined);

  const noop = r.changes.find((c) => c.address === 'aws_iam_role.app');
  assert.deepEqual(noop.changedProperties, {});
});

test('values are truncated to 2000 chars', () => {
  const p = plan();
  p.resource_changes[1].change.after.description = 'x'.repeat(5000);
  const sg = parseTerraformPlan(p).changes.find((c) => c.address === 'aws_security_group.web');
  const after = sg.changedProperties.description.after;
  assert.ok(after.startsWith('x'.repeat(2000)));
  assert.ok(after.length < 2100);
  assert.match(after, /truncated 3000 chars/);
});

test('replace keeps replace_paths, action_reason, after_unknown, module_address', () => {
  const db = parseTerraformPlan(plan()).changes.find((c) => c.address === 'module.database.aws_db_instance.primary');
  assert.equal(db.action, 'replace');
  assert.deepEqual(db.replacePaths, [['engine_version']]);
  assert.equal(db.actionReason, 'replace_because_cannot_update');
  assert.deepEqual(db.afterUnknown, { endpoint: true });
  assert.equal(db.moduleAddress, 'module.database');
});

test('sensitive values are redacted before reaching the model', () => {
  const db = parseTerraformPlan(plan()).changes.find((c) => c.address === 'module.database.aws_db_instance.primary');
  assert.equal(db.changedProperties.password.before, '(sensitive value)');
  assert.equal(db.changedProperties.password.after, '(sensitive value)');
  assert.ok(!JSON.stringify(db).includes('old-secret'));
  assert.ok(!JSON.stringify(db).includes('new-secret'));

  assert.deepEqual(redactSensitive({ a: 1, b: { c: 2, d: 3 } }, { b: { c: true } }), { a: 1, b: { c: '(sensitive value)', d: 3 } });
});

test('relevantModuleKeys strips "module." and [..] indexes for non-noop changes', () => {
  const r = parseTerraformPlan(plan());
  assert.deepEqual([...relevantModuleKeys(r.changes)].sort(), ['database', 'network.subnets']);
  assert.deepEqual(
    [...relevantModuleKeys([{ action: 'update', moduleAddress: 'module.a.module.b["x"]' }])],
    ['a.b'],
  );
  assert.deepEqual([...relevantModuleKeys([{ action: 'noop', moduleAddress: 'module.skip' }])], []);
  assert.deepEqual([...relevantModuleKeys([{ action: 'create' }])], []);
});

test('format auto-detection', () => {
  assert.equal(detectPlanFormat({ resource_changes: [] }), 'terraform');
  assert.equal(detectPlanFormat({ Changes: [] }), 'cfn-changeset');
  assert.equal(detectPlanFormat({ ChangeSetName: 'x' }), 'cfn-changeset');
  assert.equal(detectPlanFormat({ terraform_version: '1.9.0' }), 'terraform');
  assert.equal(detectPlanFormat({ foo: 1 }), null);
  assert.equal(detectPlanFormat([]), null);
});

test('parsePlanText resolves format and reports errors', () => {
  assert.equal(parsePlanText(readFixture('terraform-plan.json')).format, 'terraform');
  assert.equal(parsePlanText(readFixture('cfn-changeset.json')).format, 'cfn-changeset');
  assert.equal(parsePlanText(readFixture('terraform-plan.json'), { format: 'terraform' }).stats.create, 1);
  assert.throws(() => parsePlanText('{not json'), /not valid JSON/);
  assert.throws(() => parsePlanText('{"foo":1}'), /Could not detect plan format/);
  assert.throws(() => parsePlanText('{}', { format: 'pulumi' }), /Unknown --plan-format/);
});
