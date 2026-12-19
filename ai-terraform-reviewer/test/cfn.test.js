import test from 'node:test';
import assert from 'node:assert/strict';
import { cfnAction, isStatefulCfnType, parseCfnChangeSet } from '../src/cfnChangeset.js';
import { readJsonFixture } from './helpers.js';

const cs = () => readJsonFixture('cfn-changeset.json');

test('cfnAction maps Add/Remove/Modify/other', () => {
  assert.equal(cfnAction({ Action: 'Add' }).action, 'create');
  assert.equal(cfnAction({ Action: 'Remove' }).action, 'delete');
  assert.equal(cfnAction({ Action: 'Modify', Replacement: 'False' }).action, 'update');
  assert.equal(cfnAction({ Action: 'Modify' }).action, 'update');
  assert.equal(cfnAction({ Action: 'Modify', Replacement: 'True' }).action, 'replace');
  const cond = cfnAction({ Action: 'Modify', Replacement: 'Conditional' });
  assert.equal(cond.action, 'replace');
  assert.match(cond.actionReason, /Conditional/);
  assert.equal(cfnAction({ Action: 'Dynamic' }).action, 'noop');
  assert.equal(cfnAction({ Action: 'Import' }).action, 'noop');
});

test('parseCfnChangeSet stats and shape', () => {
  const r = parseCfnChangeSet(cs());
  assert.deepEqual(r.stats, { create: 1, update: 1, delete: 1, replace: 2, noop: 1 });
  assert.ok(Array.isArray(r.changes) && Array.isArray(r.highRiskChanges));
  assert.equal(r.changes.find((c) => c.address === 'AppBucket').type, 'AWS::S3::Bucket');
});

test('address is the LogicalResourceId', () => {
  const r = parseCfnChangeSet(cs());
  assert.deepEqual(
    r.changes.map((c) => c.address),
    ['AppBucket', 'WebFunction', 'DbInstance', 'JobQueue', 'OldTable', 'Ping'],
  );
});

test('conditional replacement is noted in actionReason', () => {
  const q = parseCfnChangeSet(cs()).changes.find((c) => c.address === 'JobQueue');
  assert.equal(q.action, 'replace');
  assert.match(q.actionReason, /Conditional/);
  assert.deepEqual(q.replacePaths, ['QueueName']);
});

test('changedProperties come from Details[].Target', () => {
  const fn = parseCfnChangeSet(cs()).changes.find((c) => c.address === 'WebFunction');
  assert.deepEqual(fn.changedProperties.MemorySize, { before: '128', after: '256', attributeChangeType: 'Modify' });
  const noop = parseCfnChangeSet(cs()).changes.find((c) => c.address === 'Ping');
  assert.deepEqual(noop.changedProperties, {});
});

test('stateful and high-risk detection uses CFN vocabulary', () => {
  assert.ok(isStatefulCfnType('AWS::RDS::DBInstance'));
  assert.ok(isStatefulCfnType('AWS::S3::Bucket'));
  assert.ok(isStatefulCfnType('AWS::DynamoDB::Table'));
  assert.ok(isStatefulCfnType('AWS::KMS::Key'));
  assert.ok(!isStatefulCfnType('AWS::Lambda::Function'));
  assert.ok(isStatefulCfnType('AWS::Lambda::Function', ['AWS::Lambda::*']));

  const r = parseCfnChangeSet(cs());
  assert.deepEqual(r.highRiskChanges.map((c) => c.address).sort(), ['DbInstance', 'JobQueue', 'OldTable']);
});

test('ignore_paths applies to logical IDs', () => {
  const r = parseCfnChangeSet(cs(), { ignore_paths: ['Old*', 'Ping'] });
  assert.deepEqual(r.stats, { create: 1, update: 1, delete: 0, replace: 2, noop: 0 });
});

test('metadata', () => {
  assert.deepEqual(parseCfnChangeSet(cs()).metadata, {
    stackName: 'app-stack',
    changeSetName: 'release-2026-12-19',
    status: 'CREATE_COMPLETE',
    executionStatus: 'AVAILABLE',
    statusReason: '',
    description: 'Release candidate',
    tags: [{ Key: 'env', Value: 'prod' }],
  });
});
