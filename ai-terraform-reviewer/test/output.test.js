import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Chalk } from 'chalk';
import { defaultOutputFile, parseOutputs, renderMarkdown, writeOutputs } from '../src/output.js';

const color = new Chalk({ level: 1 });
const plain = new Chalk({ level: 0 });

const MD = `**Resources to Add:** 1 **Resources to Change:** 2 **Resources to Destroy:** 1

### Resources to Destroy

| Resource | Change Summary | Infrastructure Impact |
|---|---|---|
| \`aws_db_instance.primary\` | engine 13.7 -> 15.4 (replace) | 🔴 Data loss if no snapshot |
| aws_subnet.private | public IP on launch | 🟡 Exposure change |
| aws_s3_bucket.logs | new bucket | 🟢 No impact |

## Overall Risk Assessment
- **Deployment:** Medium — one replacement
- **Security:** High — SG opened to 0.0.0.0/0
- **Data Loss:** Low — snapshot taken

*Context: feature/pg15 → main · prod · Terraform 1.9.5*`;

test('parseOutputs validates and de-duplicates', () => {
  assert.deepEqual(parseOutputs(), ['console']);
  assert.deepEqual(parseOutputs('console, file,bitbucket,file'), ['console', 'file', 'bitbucket']);
  assert.throws(() => parseOutputs('console,slack'), /Unknown output target/);
  assert.throws(() => parseOutputs(' , '), /at least one/);
});

test('default output file names', () => {
  assert.equal(defaultOutputFile({ workspace: 'acme', repo: 'infra', pr: 42 }), 'tf-summary-acme-infra-pr42.md');
  assert.equal(defaultOutputFile({}), 'tf-summary-local.md');
  assert.equal(defaultOutputFile({ workspace: 'acme', repo: 'infra' }), 'tf-summary-local.md');
  assert.equal(defaultOutputFile({ workspace: 'a/b', repo: 'c d', pr: 1 }), 'tf-summary-a_b-c_d-pr1.md');
});

test('console render: high red, medium yellow, low green', () => {
  const out = renderMarkdown(MD, color);
  const lineWith = (needle) => out.split('\n').find((l) => l.includes(needle));

  assert.ok(lineWith('aws_db_instance.primary').includes('\u001b[31m'), 'high is red');
  assert.ok(lineWith('aws_subnet.private').includes('\u001b[33m'), 'medium is yellow');
  assert.ok(lineWith('aws_s3_bucket.logs').includes('\u001b[32m'), 'low is green');
});

test('console render: markdown syntax is rendered, not echoed', () => {
  const out = renderMarkdown(MD, plain);
  assert.ok(!out.includes('**'), 'bold markers removed');
  assert.ok(!out.includes('###'), 'heading markers removed');
  assert.ok(!out.includes('|---|'), 'separator row replaced');
  assert.ok(!out.includes('`'), 'code ticks removed');
  assert.match(out, /Resources to Add: 1 Resources to Change: 2 Resources to Destroy: 1/);
  assert.match(out, /• Deployment: Medium/);
  assert.match(out, /Context: feature\/pg15 → main/);
});

test('console render: table columns are aligned', () => {
  const rows = renderMarkdown(MD, plain)
    .split('\n')
    .filter((l) => l.includes('│'));
  assert.equal(rows.length, 4); // header + 3 rows
  const cols = rows.map((r) => r.indexOf('│'));
  assert.ok(cols.every((c) => c === cols[0]), `first column separators line up: ${cols}`);
});

test('console render: risk ratings in the risk section are coloured', () => {
  const out = renderMarkdown(MD, color);
  assert.match(out, /\u001b\[31mHigh\u001b\[39m/);
  assert.match(out, /\u001b\[33mMedium\u001b\[39m/);
  assert.match(out, /\u001b\[32mLow\u001b\[39m/);
});

test('writeOutputs: console + file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfr-out-'));
  const dest = path.join(dir, 'nested', 'summary.md');
  let printed = '';
  const res = await writeOutputs({
    markdown: MD,
    outputs: ['console', 'file'],
    file: dest,
    deps: { stdout: { write: (s) => (printed += s) }, chalk: plain },
  });
  assert.equal(res.file, dest);
  assert.equal(fs.readFileSync(dest, 'utf8'), `${MD}\n`, 'file holds raw markdown');
  assert.match(printed, /Resources to Add: 1/);
});

test('writeOutputs: bitbucket posts the raw markdown', async () => {
  const bodies = [];
  const fetchStub = async (url, init) => {
    bodies.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 201, json: async () => ({}) };
  };
  await writeOutputs({
    markdown: 'MD',
    outputs: ['bitbucket'],
    target: { workspace: 'acme', repo: 'infra', pr: 7 },
    creds: { username: 'u', apiToken: 't' },
    summaryType: 'apply',
    deps: { fetch: fetchStub, stdout: { write: () => assert.fail('console not requested') } },
  });
  assert.match(bodies[0].url, /pullrequests\/7\/comments$/);
  assert.equal(bodies[0].body.content.raw, '## AI Apply Summary\n\n🤖 MD');
});
