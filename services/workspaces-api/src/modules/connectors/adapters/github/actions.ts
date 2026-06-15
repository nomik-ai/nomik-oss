// WS-CONNECTORS-SDK — GitHub connector action (full REST passthrough via Octokit).
//
// One passthrough tool dispatches any @octokit/rest method (or the generic
// octokit.request), so the entire GitHub REST API (docs.github.com/rest) is
// reachable, not a curated slice.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction, type SdkPassthroughInput } from '../../sdkPassthrough';
import { getOctokit } from './client';

// Octokit endpoint methods return { data, status, headers, url } — agent wants data.
const unwrapData = (raw: unknown): unknown =>
  raw && typeof raw === 'object' && 'data' in raw ? (raw as { data: unknown }).data : raw;

// Most repo-scoped Octokit methods (rest.issues.*, rest.pulls.*, rest.repos.*,
// rest.actions.*, rest.checks.*, rest.git.*) require both `owner` and `repo`.
// Surface a clear platform-side error when the agent omits one — GitHub's own
// 422 is generic enough that the agent often confabulates a retry. Org-scoped
// (rest.orgs.*) and user-scoped (rest.users.*) endpoints are EXEMPT — they
// have their own required keys (org / username). The generic `request` method
// (positional `args`) bypasses this check; owner/repo are in the URL template.
const REPO_SCOPED_PREFIXES = [
  'rest.issues.', 'rest.pulls.', 'rest.repos.', 'rest.actions.',
  'rest.checks.', 'rest.git.', 'rest.codeScanning.', 'rest.codespaces.',
  'rest.dependabot.', 'rest.migrations.', 'rest.projects.', 'rest.pages.',
  'rest.releases.', 'rest.secretScanning.',
];
function requireOwnerAndRepoForRepoMethods(input: SdkPassthroughInput): string | null {
  if (input.args) return null;  // positional `request` bypass
  const needsRepoScope = REPO_SCOPED_PREFIXES.some((p) => input.method.startsWith(p));
  if (!needsRepoScope) return null;
  const params = input.params as { owner?: unknown; repo?: unknown } | undefined;
  const hasOwner = params && typeof params.owner === 'string' && params.owner.length > 0;
  const hasRepo = params && typeof params.repo === 'string' && params.repo.length > 0;
  if (hasOwner && hasRepo) return null;
  const missing = !hasOwner && !hasRepo ? 'owner + repo' : !hasOwner ? 'owner' : 'repo';
  return `github.api: method "${input.method}" requires params.${missing} (e.g. params: {owner: "<org>", repo: "<name>", ...}).`;
}

export const githubApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'github',
  description:
    'Call ANY GitHub REST API endpoint via Octokit. `method` is a typed endpoint path — e.g. ' +
    '"rest.issues.create", "rest.issues.listForRepo", "rest.pulls.create", "rest.pulls.merge", ' +
    '"rest.repos.get", "rest.repos.createOrUpdateFileContents", "rest.actions.listWorkflowRuns", ' +
    '"rest.search.issuesAndPullRequests". `params` is the endpoint\'s parameters object (owner/repo + body). ' +
    'Examples — open issue: {method:"rest.issues.create", params:{owner:"acme", repo:"api", title:"Bug", body:"…"}}; ' +
    'list PRs: {method:"rest.pulls.list", params:{owner:"acme", repo:"api", state:"open"}}. For a route with no ' +
    'typed method, use the generic request with positional args: ' +
    '{method:"request", args:["GET /repos/{owner}/{repo}/commits", {owner:"acme", repo:"api"}]}. ' +
    'Reference: docs.github.com/rest.',
  getClient: (ctx) => getOctokit(ctx),
  unwrap: unwrapData,
  refineInput: requireOwnerAndRepoForRepoMethods,
});

export const githubActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  githubApiAction as ConnectorActionDefinition,
]);
