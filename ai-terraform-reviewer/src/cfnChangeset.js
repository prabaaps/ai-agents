import { matchesAny, truncateValue } from './util.js';
import { emptyStats, isDestructive } from './plan.js';

const MAX_VALUE_CHARS = 2000;

/** Stateful resource types (CloudFormation vocabulary). */
export const CFN_STATEFUL_TYPES = new Set([
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBSubnetGroup',
  'AWS::DynamoDB::Table',
  'AWS::DocDB::DBCluster',
  'AWS::Neptune::DBCluster',
  'AWS::Redshift::Cluster',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::ReplicationGroup',
  'AWS::S3::Bucket',
  'AWS::EC2::Volume',
  'AWS::EFS::FileSystem',
  'AWS::FSx::FileSystem',
  'AWS::MSK::Cluster',
  'AWS::Kinesis::Stream',
  'AWS::SQS::Queue',
  'AWS::OpenSearchService::Domain',
  'AWS::Elasticsearch::Domain',
  'AWS::KMS::Key',
  'AWS::SecretsManager::Secret',
  'AWS::CertificateManager::Certificate',
]);

export function isStatefulCfnType(type, criticalTypes = []) {
  if (typeof type !== 'string') return false;
  if (CFN_STATEFUL_TYPES.has(type)) return true;
  return criticalTypes.length > 0 && matchesAny(type, criticalTypes);
}

/** Map a CFN ResourceChange to `{ action, actionReason }`. */
export function cfnAction(rc) {
  switch (rc?.Action) {
    case 'Add':
      return { action: 'create' };
    case 'Remove':
      return { action: 'delete' };
    case 'Modify':
      if (rc.Replacement === 'True') return { action: 'replace', actionReason: 'Replacement: True' };
      if (rc.Replacement === 'Conditional') {
        return { action: 'replace', actionReason: 'Replacement: Conditional (may be replaced depending on the final values)' };
      }
      return { action: 'update' };
    default:
      return { action: 'noop' };
  }
}

function changedProperties(details = []) {
  const props = {};
  for (const d of details) {
    const t = d?.Target;
    if (!t) continue;
    const key = t.Name || t.Attribute;
    if (!key) continue;
    const entry = props[key] ?? {};
    if (t.BeforeValue !== undefined) entry.before = truncateValue(t.BeforeValue, MAX_VALUE_CHARS);
    if (t.AfterValue !== undefined) entry.after = truncateValue(t.AfterValue, MAX_VALUE_CHARS);
    if (t.RequiresRecreation && t.RequiresRecreation !== 'Never') entry.requiresRecreation = t.RequiresRecreation;
    if (t.AttributeChangeType) entry.attributeChangeType = t.AttributeChangeType;
    props[key] = entry;
  }
  return props;
}

/**
 * Parse `aws cloudformation describe-change-set` output. Same output shape as the Terraform parser.
 * @param {object} cs parsed JSON
 * @param {{ignore_paths?: string[], critical_resource_types?: string[]}} [rules]
 */
export function parseCfnChangeSet(cs, rules = {}) {
  if (!cs || typeof cs !== 'object') throw new Error('CloudFormation change set must be a JSON object');
  const ignore = rules.ignore_paths ?? [];
  const critical = rules.critical_resource_types ?? [];

  const stats = emptyStats();
  const changes = [];

  for (const item of cs.Changes ?? []) {
    const rc = item?.ResourceChange;
    if (!rc || typeof rc.LogicalResourceId !== 'string') continue;
    const address = rc.LogicalResourceId;
    if (ignore.length && matchesAny(address, ignore)) continue;

    const { action, actionReason } = cfnAction(rc);
    stats[action] += 1;

    const recreate = (rc.Details ?? [])
      .filter((d) => d?.Target && d.Target.RequiresRecreation && d.Target.RequiresRecreation !== 'Never')
      .map((d) => d.Target.Name || d.Target.Attribute)
      .filter(Boolean);

    const entry = {
      address,
      type: rc.ResourceType,
      name: rc.LogicalResourceId,
      physicalId: rc.PhysicalResourceId,
      action,
      actions: [rc.Action, rc.Replacement && rc.Replacement !== 'False' ? `Replacement=${rc.Replacement}` : null].filter(Boolean),
      actionReason,
      replacePaths: recreate.length ? recreate : undefined,
      scope: rc.Scope,
      changedProperties: action === 'noop' ? {} : changedProperties(rc.Details),
      isStateful: isStatefulCfnType(rc.ResourceType, critical),
    };
    for (const k of Object.keys(entry)) if (entry[k] === undefined) delete entry[k];
    changes.push(entry);
  }

  const highRiskChanges = changes.filter((c) => isDestructive(c.action) && c.isStateful);

  return {
    stats,
    changes,
    highRiskChanges,
    metadata: {
      stackName: cs.StackName,
      changeSetName: cs.ChangeSetName,
      status: cs.Status,
      executionStatus: cs.ExecutionStatus,
      statusReason: cs.StatusReason,
      description: cs.Description,
      tags: cs.Tags,
    },
  };
}
