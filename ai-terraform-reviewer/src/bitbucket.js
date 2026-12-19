import { logger } from './logger.js';
import { fetchWithTimeout, withRetry } from './util.js';

export const BITBUCKET_API = 'https://api.bitbucket.org/2.0';
export const BITBUCKET_TIMEOUT_MS = 120_000;
export const BITBUCKET_RETRIES = 3;

export function basicAuthHeader(username, apiToken) {
  return `Basic ${Buffer.from(`${username}:${apiToken}`).toString('base64')}`;
}

export function assertBitbucketCreds(creds) {
  const missing = [];
  if (!creds?.username) missing.push('BITBUCKET_USERNAME');
  if (!creds?.apiToken) missing.push('BITBUCKET_API_TOKEN');
  if (missing.length) throw new Error(`Missing Bitbucket credentials: ${missing.join(', ')}`);
}

async function request(method, url, creds, body, deps) {
  const doFetch = deps.fetch ?? fetchWithTimeout;
  return withRetry(
    async () => {
      const res = await doFetch(
        url,
        {
          method,
          headers: {
            authorization: basicAuthHeader(creds.username, creds.apiToken),
            accept: 'application/json',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
        BITBUCKET_TIMEOUT_MS,
      );
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`Bitbucket ${method} ${new URL(url).pathname} failed: ${res.status} ${text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    },
    { retries: BITBUCKET_RETRIES, label: 'Bitbucket request', sleepFn: deps.sleepFn },
  );
}

const prPath = ({ workspace, repo, pr }) =>
  `${BITBUCKET_API}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}/pullrequests/${encodeURIComponent(pr)}`;

/** Fetch PR metadata. Throws on failure; callers decide whether to continue without it. */
export async function fetchPullRequest(target, creds, deps = {}) {
  assertBitbucketCreds(creds);
  const pr = await request('GET', prPath(target), creds, undefined, deps);
  return {
    id: pr.id,
    title: pr.title,
    description: pr.description,
    state: pr.state,
    author: pr.author?.display_name ?? pr.author?.nickname,
    sourceBranch: pr.source?.branch?.name,
    destinationBranch: pr.destination?.branch?.name,
    url: pr.links?.html?.href,
  };
}

export const commentHeading = (summaryType) => (summaryType === 'apply' ? 'AI Apply Summary' : 'AI Plan Summary');

/** Body of the PR comment (robot emoji prefix on the markdown). */
export function buildCommentBody(markdown, summaryType = 'plan') {
  return `## ${commentHeading(summaryType)}\n\n🤖 ${markdown}`;
}

/** POST a comment to the pull request. */
export async function postPullRequestComment(target, creds, markdown, summaryType = 'plan', deps = {}) {
  assertBitbucketCreds(creds);
  const url = `${prPath(target)}/comments`;
  const json = await request('POST', url, creds, { content: { raw: buildCommentBody(markdown, summaryType) } }, deps);
  const link = json?.links?.html?.href;
  logger.info(`Posted ${commentHeading(summaryType)} to PR #${target.pr}${link ? ` (${link})` : ''}`);
  return json;
}
