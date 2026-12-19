import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.js';
import { runReview } from '../src/review.js';
import { fixturePath } from './helpers.js';

const run = promisify(execFile);
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');

const SUMMARY = '**Resources to Add:** 1 **Resources to Change:** 3 **Resources to Destroy:** 2\n\n## Operational Impact\nStub summary.';

let server;
let baseUrl;
const requests = [];

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url, headers: req.headers, body });
      res.setHeader('content-type', 'application/json');
      if (req.url.endsWith('/messages')) {
        res.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: `\`\`\`markdown\n${SUMMARY}\n\`\`\`` }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 11, output_tokens: 7 },
          }),
        );
      } else if (req.url.endsWith('/chat/completions')) {
        res.end(JSON.stringify({ choices: [{ message: { content: SUMMARY }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

function workdir(rules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfr-cli-'));
  if (rules) fs.writeFileSync(path.join(dir, '.tf-review.json'), JSON.stringify(rules));
  return dir;
}

function cli(args, { cwd, env = {} } = {}) {
  return run(process.execPath, [CLI, ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: os.tmpdir(), LOG_LEVEL: 'info', ...env },
  });
}

async function fails(args, opts) {
  try {
    await cli(args, opts);
  } catch (err) {
    return err;
  }
  return assert.fail('expected a non-zero exit');
}

test('review (anthropic): exit 0, file output, prompt caching, repo rules applied', async () => {
  const cwd = workdir({ ignore_paths: ['aws_cloudwatch_log_group.*'], custom_instructions: 'Always mention the cost impact.' });
  const out = path.join(cwd, 'out.md');
  requests.length = 0;

  const { stdout, stderr } = await cli(
    [
      'review',
      '--plan-file', fixturePath('terraform-plan.json'),
      '--diff-file', fixturePath('terraform-diff.txt'),
      '--tfsec-file', fixturePath('tfsec.json'),
      '-o', 'console,file',
      '-f', out,
    ],
    { cwd, env: { ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: baseUrl } },
  );

  assert.match(stdout, /Resources to Add: 1/);
  assert.match(stdout, /Stub summary\./);
  assert.equal(fs.readFileSync(out, 'utf8').trim(), SUMMARY, 'wrapping fence stripped');
  assert.match(stderr, /Prompt level "full"/);

  const req = requests.find((r) => r.url.endsWith('/messages'));
  assert.equal(req.headers['x-api-key'], 'test-key');
  assert.equal(req.body.model, 'claude-haiku-4-5-20251001');
  assert.equal(req.body.max_tokens, 16384);
  assert.equal(req.body.temperature, 0);
  assert.equal(req.body.system[0].cache_control.type, 'ephemeral');
  assert.match(req.body.system[0].text, /Always mention the cost impact\./);
  const user = req.body.messages[0].content;
  assert.match(user, /\*\*Resources to Add:\*\* 1 \*\*Resources to Change:\*\* 2 \*\*Resources to Destroy:\*\* 2/, 'log group ignored -> 2 updates');
  const changesSection = user.slice(user.indexOf('## Changes (non-noop)'), user.indexOf('## High-Risk Changes'));
  assert.ok(!changesSection.includes('aws_cloudwatch_log_group'), 'ignored resource is absent from the structured changes');
  assert.match(user, /## Repository Rules\n- Resources matching these patterns are excluded[^\n]*aws_cloudwatch_log_group\.\*[^\n]*Do not report on them/);
  assert.match(user, /2 finding\(s\) in modules unrelated/);
});

test('review (openai provider via LLM_PROVIDER)', async () => {
  const cwd = workdir();
  const out = path.join(cwd, 'o.md');
  requests.length = 0;
  await cli(['review', '--plan-file', fixturePath('cfn-changeset.json'), '-o', 'file', '-f', out], {
    cwd,
    env: { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-x', OPENAI_BASE_URL: `${baseUrl}/v1` },
  });
  assert.equal(fs.readFileSync(out, 'utf8').trim(), SUMMARY);
  const req = requests.find((r) => r.url === '/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer sk-x');
  assert.match(req.body.messages[0].content, /CloudFormation \/ CDK input notes/, 'cfn auto-detected');
  assert.match(req.body.messages[1].content, /Stack: app-stack/);
});

test('review writes tf-summary-local.md by default for -o file', async () => {
  const cwd = workdir();
  await cli(['review', '--plan-file', fixturePath('terraform-plan.json'), '-o', 'file'], {
    cwd,
    env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: baseUrl },
  });
  assert.ok(fs.existsSync(path.join(cwd, 'tf-summary-local.md')));
});

test('summary-type apply with an apply file', async () => {
  const cwd = workdir();
  requests.length = 0;
  await cli(
    ['review', '--plan-file', fixturePath('terraform-plan.json'), '--summary-type', 'apply', '--apply-file', fixturePath('apply-output.txt'), '-o', 'file'],
    { cwd, env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: baseUrl } },
  );
  const req = requests.find((r) => r.url.endsWith('/messages'));
  assert.match(req.body.system[0].text, /Apply summary mode/);
  assert.match(req.body.messages[0].content, /## Apply Output/);
  assert.match(req.body.messages[0].content, /Apply complete! Resources: 3 added/);
  assert.match(req.body.messages[0].content, /Resources Added:\*\* 1 \*\*Resources Changed:\*\* 3 \*\*Resources Destroyed:\*\* 2/);
});

test('exit 1: missing plan file', async () => {
  const err = await fails(['review', '--plan-file', '/nonexistent/plan.json'], { cwd: workdir(), env: { ANTHROPIC_API_KEY: 'k' } });
  assert.equal(err.code, 1);
  assert.match(err.stderr, /Cannot read plan file/);
});

test('exit 1: --plan-file is required', async () => {
  const err = await fails(['review'], { cwd: workdir() });
  assert.equal(err.code, 1);
  assert.match(err.stderr, /--plan-file/);
});

test('exit 1: invalid plan JSON and undetectable format', async () => {
  const cwd = workdir();
  const bad = path.join(cwd, 'bad.json');
  fs.writeFileSync(bad, '{nope');
  assert.match((await fails(['review', '--plan-file', bad], { cwd, env: { ANTHROPIC_API_KEY: 'k' } })).stderr, /not valid JSON/);
  fs.writeFileSync(bad, '{"hello":1}');
  assert.match((await fails(['review', '--plan-file', bad], { cwd, env: { ANTHROPIC_API_KEY: 'k' } })).stderr, /Could not detect plan format/);
});

test('exit 1: -o bitbucket requires -w/-r/-p and credentials; other outputs do not', async () => {
  const cwd = workdir();
  const base = ['review', '--plan-file', fixturePath('terraform-plan.json'), '-o', 'bitbucket'];
  const env = { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: baseUrl };

  const e1 = await fails(base, { cwd, env });
  assert.equal(e1.code, 1);
  assert.match(e1.stderr, /workspace .*repo .*pull request/);

  const e2 = await fails([...base, '-w', 'acme', '-r', 'infra', '-p', '5'], { cwd, env });
  assert.match(e2.stderr, /BITBUCKET_USERNAME and BITBUCKET_API_TOKEN/);

  // workspace may come from the environment
  const e3 = await fails([...base, '-r', 'infra', '-p', '5'], { cwd, env: { ...env, BITBUCKET_WORKSPACE: 'acme' } });
  assert.match(e3.stderr, /BITBUCKET_USERNAME and BITBUCKET_API_TOKEN/);
  assert.ok(!/workspace/.test(e3.stderr.split('\n').filter((l) => l.includes('requires')).join('')));
});

test('exit 1: invalid option values', async () => {
  const cwd = workdir();
  const plan = fixturePath('terraform-plan.json');
  assert.equal((await fails(['review', '--plan-file', plan, '-p', 'abc'], { cwd })).code, 1);
  assert.equal((await fails(['review', '--plan-file', plan, '--plan-format', 'pulumi'], { cwd })).code, 1);
  assert.equal((await fails(['review', '--plan-file', plan, '--summary-type', 'nope'], { cwd })).code, 1);
  assert.match((await fails(['review', '--plan-file', plan, '-o', 'slack'], { cwd, env: { ANTHROPIC_API_KEY: 'k' } })).stderr, /Unknown output target/);
});

test('exit 1: missing API key', async () => {
  const err = await fails(['review', '--plan-file', fixturePath('terraform-plan.json')], { cwd: workdir() });
  assert.match(err.stderr, /ANTHROPIC_API_KEY is not set/);
});

test('--help exits 0', async () => {
  const { stdout } = await cli(['review', '--help'], { cwd: workdir() });
  for (const flag of ['--plan-file', '--plan-format', '--summary-type', '--diff-file', '--apply-file', '--tfsec-file', '--workspace', '--repo', '--pr', '--output', '--output-file']) {
    assert.ok(stdout.includes(flag), `help lists ${flag}`);
  }
});

test('runReview in-process: PR metadata fetch failure is tolerated, comment still posted', async () => {
  const calls = [];
  const fetchStub = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    if (init.method === 'GET') return { ok: false, status: 404, text: async () => 'missing' };
    return { ok: true, status: 201, json: async () => ({ links: { html: { href: 'https://bb/c/1' } } }) };
  };
  const anthropicCalls = [];
  const anthropicClient = {
    messages: {
      create: async (args) => {
        anthropicCalls.push(args);
        return { content: [{ type: 'text', text: SUMMARY }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
      },
    },
  };
  const config = loadConfig({ ANTHROPIC_API_KEY: 'k', BITBUCKET_USERNAME: 'u', BITBUCKET_API_TOKEN: 't', BITBUCKET_WORKSPACE: 'acme' });
  const r = await runReview(
    { planFile: fixturePath('terraform-plan.json'), planFormat: 'auto', summaryType: 'plan', output: 'bitbucket', repo: 'infra', pr: 9 },
    { config, rules: { ignore_paths: [], critical_resource_types: [], custom_instructions: null, provider: null, model: null }, deps: { fetch: fetchStub, anthropicClient, sleepFn: async () => {} } },
  );

  assert.ok(!anthropicCalls[0].messages[0].content.includes('## PR Metadata'), 'continued without PR metadata');
  const post = calls.find((c) => c.method === 'POST');
  assert.match(post.url, /\/repositories\/acme\/infra\/pullrequests\/9\/comments$/);
  assert.equal(JSON.parse(post.body).content.raw, `## AI Plan Summary\n\n🤖 ${SUMMARY}`);
  assert.equal(r.promptLevel, 'full');
});

test('runReview in-process: PR metadata is included when available', async () => {
  const fetchStub = async (url, init) =>
    init.method === 'GET'
      ? {
          ok: true,
          status: 200,
          json: async () => ({ id: 9, title: 'Bump pg', state: 'OPEN', author: { display_name: 'P' }, source: { branch: { name: 'feat' } }, destination: { branch: { name: 'main' } } }),
        }
      : { ok: true, status: 201, json: async () => ({}) };
  const seen = [];
  const anthropicClient = {
    messages: {
      create: async (args) => {
        seen.push(args);
        return { content: [{ type: 'text', text: SUMMARY }], stop_reason: 'end_turn', usage: {} };
      },
    },
  };
  const config = loadConfig({ ANTHROPIC_API_KEY: 'k', BITBUCKET_USERNAME: 'u', BITBUCKET_API_TOKEN: 't' });
  await runReview(
    { planFile: fixturePath('terraform-plan.json'), output: 'bitbucket', workspace: 'acme', repo: 'infra', pr: 9 },
    { config, rules: { ignore_paths: [], critical_resource_types: [], custom_instructions: null }, deps: { fetch: fetchStub, anthropicClient } },
  );
  assert.match(seen[0].messages[0].content, /Title: Bump pg/);
  assert.match(seen[0].messages[0].content, /Branches: feat → main/);
});
