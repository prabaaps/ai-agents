import test from 'node:test';
import assert from 'node:assert/strict';
import { basicAuthHeader, buildCommentBody, fetchPullRequest, postPullRequestComment } from '../src/bitbucket.js';

const creds = { username: 'praba', apiToken: 'tok' };
const target = { workspace: 'acme', repo: 'infra', pr: 42 };
const noSleep = async () => {};

const jsonRes = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

test('Basic auth header', () => {
  assert.equal(basicAuthHeader('praba', 'tok'), `Basic ${Buffer.from('praba:tok').toString('base64')}`);
});

test('comment body: heading + robot emoji prefix, plan vs apply', () => {
  assert.equal(buildCommentBody('**x**', 'plan'), '## AI Plan Summary\n\n🤖 **x**');
  assert.equal(buildCommentBody('**x**', 'apply'), '## AI Apply Summary\n\n🤖 **x**');
});

test('POST /2.0/repositories/{ws}/{repo}/pullrequests/{id}/comments with content.raw', async () => {
  const seen = [];
  const fetchStub = async (url, init, timeout) => {
    seen.push({ url, init, timeout });
    return jsonRes({ links: { html: { href: 'https://bitbucket.org/c/1' } } });
  };
  const r = await postPullRequestComment(target, creds, 'MD', 'plan', { fetch: fetchStub });

  assert.equal(seen[0].url, 'https://api.bitbucket.org/2.0/repositories/acme/infra/pullrequests/42/comments');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.authorization, basicAuthHeader('praba', 'tok'));
  assert.equal(seen[0].init.headers['content-type'], 'application/json');
  assert.equal(seen[0].timeout, 120_000);
  assert.deepEqual(JSON.parse(seen[0].init.body), { content: { raw: '## AI Plan Summary\n\n🤖 MD' } });
  assert.equal(r.links.html.href, 'https://bitbucket.org/c/1');

  await postPullRequestComment(target, creds, 'MD', 'apply', { fetch: fetchStub });
  assert.match(JSON.parse(seen[1].init.body).content.raw, /^## AI Apply Summary/);
});

test('fetchPullRequest normalizes metadata', async () => {
  const fetchStub = async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(url, 'https://api.bitbucket.org/2.0/repositories/acme/infra/pullrequests/42');
    return jsonRes({
      id: 42,
      title: 'Add bucket',
      description: 'desc',
      state: 'OPEN',
      author: { display_name: 'Praba' },
      source: { branch: { name: 'feature/x' } },
      destination: { branch: { name: 'main' } },
      links: { html: { href: 'https://bitbucket.org/pr/42' } },
    });
  };
  assert.deepEqual(await fetchPullRequest(target, creds, { fetch: fetchStub }), {
    id: 42,
    title: 'Add bucket',
    description: 'desc',
    state: 'OPEN',
    author: 'Praba',
    sourceBranch: 'feature/x',
    destinationBranch: 'main',
    url: 'https://bitbucket.org/pr/42',
  });
});

test('Bitbucket calls retry up to 3 times on 5xx', async () => {
  let n = 0;
  const flaky = async () => {
    n += 1;
    return n < 4 ? jsonRes({ error: 'busy' }, 503) : jsonRes({ ok: true });
  };
  await postPullRequestComment(target, creds, 'MD', 'plan', { fetch: flaky, sleepFn: noSleep });
  assert.equal(n, 4);

  n = 0;
  const down = async () => {
    n += 1;
    return jsonRes({ error: 'down' }, 502);
  };
  await assert.rejects(postPullRequestComment(target, creds, 'MD', 'plan', { fetch: down, sleepFn: noSleep }), /502/);
  assert.equal(n, 4, '1 attempt + 3 retries');
});

test('Bitbucket client errors are not retried and surface the status', async () => {
  let n = 0;
  const notFound = async () => {
    n += 1;
    return jsonRes({ error: 'nope' }, 404);
  };
  await assert.rejects(fetchPullRequest(target, creds, { fetch: notFound, sleepFn: noSleep }), /404/);
  assert.equal(n, 1);
});

test('missing credentials are reported before any request', async () => {
  const never = async () => assert.fail('should not call fetch');
  await assert.rejects(postPullRequestComment(target, {}, 'MD', 'plan', { fetch: never }), /BITBUCKET_USERNAME, BITBUCKET_API_TOKEN/);
});
