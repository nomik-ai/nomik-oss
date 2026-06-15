// WS-CONNECTORS-SDK — Jira connector action (full SDK passthrough via jira.js).
//
// One passthrough tool dispatches any jira.js Version3Client method, so the
// entire Jira Cloud REST API is reachable, not a curated slice.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction } from '../../sdkPassthrough';
import { getJiraClient } from './client';

export const jiraApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'jira',
  description:
    'Call ANY Jira Cloud API method via jira.js. `method` is the client path — e.g. "issues.createIssue", ' +
    '"issues.getIssue", "issues.editIssue", "issues.deleteIssue", "issueComments.addComment", ' +
    '"issueSearch.searchForIssuesUsingJql", "issues.doTransition", "projects.getProject", ' +
    '"issueWorklogs.addWorklog", "users.getUser". `params` is the method\'s request object. Examples — ' +
    'create: {method:"issues.createIssue", params:{fields:{project:{key:"OPS"}, summary:"Bug", issuetype:{name:"Task"}}}}; ' +
    'JQL search: {method:"issueSearch.searchForIssuesUsingJql", params:{jql:"project=OPS AND status=Open", maxResults:25}}. ' +
    'Reference: developer.atlassian.com/cloud/jira/platform/rest/v3.',
  getClient: (ctx) => getJiraClient(ctx),
});

export const jiraActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  jiraApiAction as ConnectorActionDefinition,
]);
