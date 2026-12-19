import { matchesAny, truncateValue } from './util.js';

const MAX_VALUE_CHARS = 2000;

/** Built-in AWS stateful resource types (Terraform vocabulary). */
export const AWS_STATEFUL_TYPES = new Set([
  'aws_db_instance',
  'aws_rds_cluster',
  'aws_rds_cluster_instance',
  'aws_dynamodb_table',
  'aws_docdb_cluster',
  'aws_neptune_cluster',
  'aws_redshift_cluster',
  'aws_elasticache_cluster',
  'aws_elasticache_replication_group',
  'aws_s3_bucket',
  'aws_ebs_volume',
  'aws_efs_file_system',
  'aws_msk_cluster',
  'aws_kinesis_stream',
  'aws_sqs_queue',
  'aws_opensearch_domain',
  'aws_elasticsearch_domain',
  'aws_kms_key',
  'aws_secretsmanager_secret',
  'aws_db_subnet_group',
  'aws_acm_certificate',
]);

const STATEFUL_PATTERNS = [/^aws_fsx_.+_file_system$/];

export function isStatefulType(type, criticalTypes = []) {
  if (typeof type !== 'string') return false;
  if (AWS_STATEFUL_TYPES.has(type)) return true;
  if (STATEFUL_PATTERNS.some((re) => re.test(type))) return true;
  return criticalTypes.length > 0 && matchesAny(type, criticalTypes);
}

/** Map a Terraform `change.actions` array to one of our buckets. */
export function bucketAction(actions) {
  if (!Array.isArray(actions) || actions.length === 0) return 'noop';
  if (actions.length === 1 && actions[0] === 'no-op') return 'noop';
  if (actions.length === 2) return 'replace';
  if (actions.includes('delete')) return 'delete';
  if (actions.includes('create')) return 'create';
  if (actions.length === 1 && actions[0] === 'update') return 'update';
  return 'noop';
}

export function emptyStats() {
  return { create: 0, update: 0, delete: 0, replace: 0, noop: 0 };
}

export const isDestructive = (action) => action === 'delete' || action === 'replace';

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

const isEqual = (a, b) => stableStringify(a) === stableStringify(b);

/**
 * Replace values flagged in a Terraform `*_sensitive` marker with a placeholder so
 * secrets from `terraform show -json` never reach the LLM or the PR comment.
 */
export function redactSensitive(value, marker) {
  if (marker === true) return '(sensitive value)';
  if (!marker || typeof marker !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v, i) => redactSensitive(v, Array.isArray(marker) ? marker[i] : undefined));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactSensitive(v, marker[k]);
    return out;
  }
  return value;
}

/** Top-level before/after delta of a resource change. */
function diffProperties(change) {
  const before = change.before && typeof change.before === 'object' ? change.before : undefined;
  const after = change.after && typeof change.after === 'object' ? change.after : undefined;
  const unknown = change.after_unknown && typeof change.after_unknown === 'object' ? change.after_unknown : {};
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  // Attributes only known after apply are absent from `after`; surface them explicitly.
  for (const [k, v] of Object.entries(unknown)) if (v === true) keys.add(k);

  const props = {};
  for (const key of [...keys].sort()) {
    const hasBefore = before !== undefined && key in before;
    const afterUnknown = unknown[key] === true && !(after && key in after);
    const hasAfter = (after !== undefined && key in after) || afterUnknown;
    const b = hasBefore ? before[key] : undefined;
    const a = afterUnknown ? '(known after apply)' : hasAfter ? after[key] : undefined;
    if (hasBefore && hasAfter && !afterUnknown && isEqual(b, a)) continue;
    if (!hasBefore && !hasAfter) continue;
    if (afterUnknown && hasBefore && b === undefined) continue;

    const entry = {};
    if (hasBefore) entry.before = truncateValue(redactSensitive(b, change.before_sensitive?.[key]), MAX_VALUE_CHARS);
    if (hasAfter) {
      entry.after = afterUnknown
        ? a
        : truncateValue(redactSensitive(a, change.after_sensitive?.[key]), MAX_VALUE_CHARS);
    }
    props[key] = entry;
  }
  return props;
}

/**
 * Parse `terraform show -json` plan output.
 * @param {object} plan parsed JSON
 * @param {{ignore_paths?: string[], critical_resource_types?: string[]}} [rules]
 */
export function parseTerraformPlan(plan, rules = {}) {
  if (!plan || typeof plan !== 'object') throw new Error('Terraform plan must be a JSON object');
  const ignore = rules.ignore_paths ?? [];
  const critical = rules.critical_resource_types ?? [];

  const stats = emptyStats();
  const changes = [];

  for (const rc of plan.resource_changes ?? []) {
    const address = rc.address;
    if (typeof address !== 'string') continue;
    if (ignore.length && matchesAny(address, ignore)) continue;

    const change = rc.change ?? {};
    const action = bucketAction(change.actions);
    stats[action] += 1;

    const entry = {
      address,
      type: rc.type,
      name: rc.name,
      mode: rc.mode,
      providerName: rc.provider_name,
      moduleAddress: rc.module_address,
      action,
      actions: change.actions ?? [],
      actionReason: rc.action_reason ?? change.action_reason,
      replacePaths: change.replace_paths,
      afterUnknown: change.after_unknown,
      changedProperties: action === 'noop' ? {} : diffProperties(change),
      isStateful: isStatefulType(rc.type, critical),
    };
    for (const k of Object.keys(entry)) if (entry[k] === undefined) delete entry[k];
    changes.push(entry);
  }

  const highRiskChanges = changes.filter((c) => isDestructive(c.action) && c.isStateful);

  return {
    stats,
    changes,
    highRiskChanges,
    metadata: { terraformVersion: plan.terraform_version, formatVersion: plan.format_version },
  };
}

/**
 * Module keys touched by non-noop changes:
 * `module.a.module.b["x"]` -> `a.b` (the `module.` prefixes and `[..]` indexes removed).
 */
export function relevantModuleKeys(changes = []) {
  const keys = new Set();
  for (const c of changes) {
    if (c.action === 'noop' || !c.moduleAddress) continue;
    const key = c.moduleAddress
      .replace(/\[[^\]]*\]/g, '')
      .replace(/(^|\.)module\./g, '$1')
      .replace(/^module\./, '');
    if (key) keys.add(key);
  }
  return keys;
}
