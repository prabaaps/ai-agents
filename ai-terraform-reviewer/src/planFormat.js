import { parseTerraformPlan } from './plan.js';
import { parseCfnChangeSet } from './cfnChangeset.js';

export const PLAN_FORMATS = ['terraform', 'cfn-changeset', 'auto'];

/** Detect the plan format of parsed JSON. Returns 'terraform' | 'cfn-changeset' | null. */
export function detectPlanFormat(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if ('resource_changes' in json) return 'terraform';
  if ('Changes' in json || 'ChangeSetName' in json) return 'cfn-changeset';
  // `terraform show -json` omits resource_changes when nothing changes.
  if ('terraform_version' in json || 'planned_values' in json) return 'terraform';
  return null;
}

/**
 * Parse a plan file's JSON text into the common shape plus the resolved format.
 * @returns {{format: 'terraform'|'cfn-changeset', stats, changes, highRiskChanges, metadata}}
 */
export function parsePlanText(text, { format = 'auto', rules = {} } = {}) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`Plan file is not valid JSON: ${err.message}`);
  }
  if (!PLAN_FORMATS.includes(format)) {
    throw new Error(`Unknown --plan-format "${format}" (expected terraform, cfn-changeset or auto)`);
  }
  const resolved = format === 'auto' ? detectPlanFormat(json) : format;
  if (!resolved) {
    throw new Error(
      'Could not detect plan format: expected `resource_changes` (terraform show -json) or `Changes`/`ChangeSetName` (describe-change-set)',
    );
  }
  const parsed = resolved === 'terraform' ? parseTerraformPlan(json, rules) : parseCfnChangeSet(json, rules);
  return { format: resolved, ...parsed };
}
