// WS-CONNECTORS-SDK — Linear connector action (raw GraphQL passthrough).
//
// Linear's API is pure GraphQL, so the truest 100%-coverage passthrough is a
// raw query executor. LinearClient exposes `.client.rawRequest(query, vars)` —
// one tool gives the agent the entire Linear GraphQL schema (queries AND
// mutations), not a curated slice.

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionContext, ConnectorActionResult } from '../../types';
import { getLinearClient } from './client';

const graphqlInput = z.object({
  query: z.string().min(1).describe('A GraphQL query or mutation document.'),
  variables: z.record(z.string(), z.unknown()).optional().describe('Variables object referenced by the document.'),
});

export const linearGraphqlAction: ConnectorActionDefinition<z.infer<typeof graphqlInput>> = {
  name: 'graphql',
  description:
    'Run ANY Linear GraphQL query or mutation (Linear has no REST API — GraphQL is the whole surface). ' +
    '`query` is the GraphQL document, `variables` its variables. Examples — list issues: ' +
    '{query:"query { issues(first: 20) { nodes { id title state { name } } } }"}; create issue: ' +
    '{query:"mutation($i: IssueCreateInput!) { issueCreate(input: $i) { success issue { id identifier } } }", ' +
    'variables:{i:{teamId:"<id>", title:"Bug"}}}. Discover the schema via introspection if unsure. ' +
    'Reference: developers.linear.app/docs/graphql.',
  inputSchema: graphqlInput,
  handler: async (input, ctx: ConnectorActionContext): Promise<ConnectorActionResult> => {
    const client = getLinearClient(ctx);
    // `.client` is the underlying GraphQL client; rawRequest returns { data, extensions, … }.
    const res = await (client.client as { rawRequest: (q: string, v?: unknown) => Promise<{ data?: unknown }> })
      .rawRequest(input.query, input.variables ?? {});
    return {
      data: res?.data ?? res,
      widget: {
        schema: 'nomik.widget.v1',
        source: { connector: 'linear', ref: 'linear.graphql' },
        blocks: [{ type: 'card.summary', title: 'Linear GraphQL', body: '', footer: 'linear' }],
      },
    };
  },
};

export const linearActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  linearGraphqlAction as ConnectorActionDefinition,
]);
