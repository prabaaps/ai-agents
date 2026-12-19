import { truncate } from './util.js';

const SEVERITY_MAP = {
  CRITICAL: 'critical',
  HIGH: 'critical',
  MEDIUM: 'warning',
  LOW: 'suggestion',
};

const SEVERITY_ORDER = { critical: 0, warning: 1, suggestion: 2 };

/** Matches `terraform/modules/<key>/...` anywhere in a path (handles ./ and absolute prefixes). */
const MODULE_PATH_RE = /(?:^|\/)terraform\/modules\/([^/]+)\//;

export function mapSeverity(severity) {
  return SEVERITY_MAP[String(severity ?? '').toUpperCase()] ?? 'suggestion';
}

/** Marker returned when no tfsec report was supplied. */
export function unavailableTfsec() {
  return {
    available: false,
    findings: [],
    counts: { critical: 0, warning: 0, suggestion: 0 },
    scopedOutCount: 0,
  };
}

function normalizeFinding(r) {
  const loc = r.location ?? {};
  const file = String(loc.filename ?? r.filename ?? r.file ?? '').replace(/\\/g, '/');
  return {
    severity: mapSeverity(r.severity),
    originalSeverity: r.severity,
    ruleId: r.rule_id ?? r.long_id ?? r.id,
    description: truncate(String(r.description ?? r.rule_description ?? ''), 500),
    resource: r.resource,
    file,
    startLine: loc.start_line ?? r.start_line,
    endLine: loc.end_line ?? r.end_line,
    resolution: r.resolution ? truncate(String(r.resolution), 300) : undefined,
  };
}

/**
 * Parse a tfsec JSON report.
 * @param {object|Array|null} report parsed tfsec JSON (`{results: [...]}`)
 * @param {{relevantKeys?: Set<string>|null}} [opts] when given (Terraform only), findings under
 *   `terraform/modules/<key>/` are dropped unless `<key>` is in the set; they are counted in `scopedOutCount`.
 */
export function parseTfsec(report, { relevantKeys = null } = {}) {
  if (report === null || report === undefined) return unavailableTfsec();
  const raw = Array.isArray(report) ? report : report.results ?? [];
  if (!Array.isArray(raw)) throw new Error('tfsec report: expected `results` to be an array');

  const findings = [];
  let scopedOutCount = 0;
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const f = normalizeFinding(r);
    if (relevantKeys) {
      const m = f.file.match(MODULE_PATH_RE);
      if (m && !relevantKeys.has(m[1])) {
        scopedOutCount += 1;
        continue;
      }
    }
    findings.push(f);
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const counts = { critical: 0, warning: 0, suggestion: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return { available: true, findings, counts, scopedOutCount };
}
