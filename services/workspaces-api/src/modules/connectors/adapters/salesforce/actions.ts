// WS-CONNECTORS-SDK — Salesforce connector action (jsforce passthrough).
//
// jsforce wraps Salesforce's REST/SOQL/SOSL surface around one Connection. A
// single op-dispatched tool covers it all: SOQL query, SOSL search, sObject DML
// on ANY object (standard or custom__c), and a generic `request` escape hatch
// for any REST resource — i.e. literally the whole API.

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionContext, ConnectorActionResult } from '../../types';
import { getSalesforceClient } from './client';

const apiInput = z.object({
  op: z.enum(['query', 'search', 'create', 'retrieve', 'update', 'delete', 'request']),
  soql: z.string().optional().describe('SOQL string (op="query").'),
  sosl: z.string().optional().describe('SOSL string (op="search").'),
  sobject: z.string().optional().describe('sObject API name for DML (op=create/retrieve/update/delete).'),
  record: z.record(z.string(), z.unknown()).optional().describe('Field map for create/update (update MUST include Id).'),
  id: z.string().optional().describe('Record id for retrieve/delete.'),
  request: z.object({
    method: z.string().optional(),
    url: z.string().min(1).describe('REST resource path, e.g. "/services/data/v60.0/limits".'),
    body: z.unknown().optional(),
  }).optional().describe('Raw REST call (op="request").'),
});

export const salesforceApiAction: ConnectorActionDefinition<z.infer<typeof apiInput>> = {
  name: 'api',
  description:
    'Call the Salesforce API via jsforce. `op` selects: "query" (SOQL in `soql`), "search" (SOSL in `sosl`), ' +
    '"create"/"retrieve"/"update"/"delete" on `sobject` (record map in `record`, id in `id`), or "request" for ' +
    'any REST resource (`request:{method,url,body}`). Works on standard AND custom objects. Examples — query: ' +
    '{op:"query", soql:"SELECT Id, Name FROM Account WHERE Industry=\'Tech\' LIMIT 50"}; create: ' +
    '{op:"create", sobject:"Contact", record:{LastName:"Bond", Email:"007@mi6.gov"}}; update: ' +
    '{op:"update", sobject:"Account", record:{Id:"001…", Phone:"+15550100"}}; raw: ' +
    '{op:"request", request:{method:"GET", url:"/services/data/v60.0/limits"}}. ' +
    'Reference: developer.salesforce.com/docs/apis.',
  inputSchema: apiInput,
  handler: async (input, ctx: ConnectorActionContext): Promise<ConnectorActionResult> => {
    const conn = getSalesforceClient(ctx);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const c = conn as any;
    let data: unknown;
    switch (input.op) {
      case 'query':
        if (!input.soql) throw new Error('salesforce: query requires `soql`');
        data = await c.query(input.soql);
        break;
      case 'search':
        if (!input.sosl) throw new Error('salesforce: search requires `sosl`');
        data = await c.search(input.sosl);
        break;
      case 'create':
        if (!input.sobject || !input.record) throw new Error('salesforce: create requires `sobject` + `record`');
        data = await c.sobject(input.sobject).create(input.record);
        break;
      case 'retrieve':
        if (!input.sobject || !input.id) throw new Error('salesforce: retrieve requires `sobject` + `id`');
        data = await c.sobject(input.sobject).retrieve(input.id);
        break;
      case 'update':
        if (!input.sobject || !input.record) throw new Error('salesforce: update requires `sobject` + `record` (incl. Id)');
        data = await c.sobject(input.sobject).update(input.record);
        break;
      case 'delete':
        if (!input.sobject || !input.id) throw new Error('salesforce: delete requires `sobject` + `id`');
        data = await c.sobject(input.sobject).destroy(input.id);
        break;
      case 'request':
        if (!input.request) throw new Error('salesforce: request requires `request`');
        data = await c.request({ method: input.request.method ?? 'GET', url: input.request.url, body: input.request.body });
        break;
    }
    return {
      data,
      widget: {
        schema: 'nomik.widget.v1',
        source: { connector: 'salesforce', ref: `salesforce.${input.op}` },
        blocks: [{ type: 'card.summary', title: `salesforce ${input.op}${input.sobject ? ` · ${input.sobject}` : ''}`, body: '', footer: 'salesforce' }],
      },
    };
  },
};

export const salesforceActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  salesforceApiAction as ConnectorActionDefinition,
]);
