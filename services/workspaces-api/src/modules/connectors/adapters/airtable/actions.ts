// WS-CONNECTORS-SDK — Airtable connector action (Records API passthrough).
//
// The `airtable` SDK is a base→table→record builder, so one op-dispatched tool
// covers its whole Records API: list (with filterByFormula/view/sort), get,
// create, update, delete — batched, on any table. base_id falls back to the
// binding's pinned default.

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionContext, ConnectorActionResult } from '../../types';
import { getAirtableContext, resolveBaseId } from './client';

const apiInput = z.object({
  op: z.enum(['list', 'get', 'create', 'update', 'delete']),
  table: z.string().min(1).describe('Table name or id.'),
  base_id: z.string().optional().describe('Base id; falls back to the connection default.'),
  record_id: z.string().optional().describe('Record id for get; or a single id for delete.'),
  records: z.array(z.unknown()).optional().describe('Batch payload: create=[{fields}], update=[{id, fields}], delete=["recId", …].'),
  fields: z.record(z.string(), z.unknown()).optional().describe('Convenience single-record create payload.'),
  select: z.record(z.string(), z.unknown()).optional().describe('List options: filterByFormula, maxRecords, pageSize, view, fields, sort.'),
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const norm = (r: any) => ({ id: r?.id, fields: r?.fields });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const normMany = (r: any) => (Array.isArray(r) ? r.map(norm) : [norm(r)]);

export const airtableApiAction: ConnectorActionDefinition<z.infer<typeof apiInput>> = {
  name: 'api',
  description:
    'Work with Airtable records. `op` selects: "list" (paginate a table, `select` carries filterByFormula/view/' +
    'sort/maxRecords), "get" (`record_id`), "create" (`fields` for one, or `records:[{fields}]` for batch), ' +
    '"update" (`records:[{id, fields}]`), "delete" (`record_id` or `records:["recId", …]`). `base_id` defaults to ' +
    'the connection. Examples — list: {op:"list", table:"Tasks", select:{filterByFormula:"{Status}=\'Open\'", maxRecords:50}}; ' +
    'create: {op:"create", table:"Tasks", fields:{Name:"Ship", Status:"Open"}}; ' +
    'update: {op:"update", table:"Tasks", records:[{id:"rec123", fields:{Status:"Done"}}]}. ' +
    'Reference: airtable.com/developers/web/api/introduction.',
  inputSchema: apiInput,
  handler: async (input, ctx: ConnectorActionContext): Promise<ConnectorActionResult> => {
    const actx = getAirtableContext(ctx);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tbl = (resolveBaseId(actx, { base_id: input.base_id }) as any)(input.table);
    let data: unknown;
    switch (input.op) {
      case 'list':
        data = (await tbl.select(input.select ?? {}).all()).map(norm);
        break;
      case 'get':
        if (!input.record_id) throw new Error('airtable: get requires `record_id`');
        data = norm(await tbl.find(input.record_id));
        break;
      case 'create': {
        const payload = input.records ?? (input.fields ? [{ fields: input.fields }] : null);
        if (!payload) throw new Error('airtable: create requires `records` or `fields`');
        data = normMany(await tbl.create(payload));
        break;
      }
      case 'update':
        if (!input.records) throw new Error('airtable: update requires `records` ([{id, fields}])');
        data = normMany(await tbl.update(input.records));
        break;
      case 'delete': {
        const ids = input.records ?? (input.record_id ? [input.record_id] : null);
        if (!ids) throw new Error('airtable: delete requires `record_id` or `records`');
        data = normMany(await tbl.destroy(ids));
        break;
      }
    }
    return {
      data,
      widget: {
        schema: 'nomik.widget.v1',
        source: { connector: 'airtable', ref: `airtable.${input.op}` },
        blocks: [{ type: 'card.summary', title: `airtable ${input.op} · ${input.table}`, body: '', footer: 'airtable' }],
      },
    };
  },
};

export const airtableActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  airtableApiAction as ConnectorActionDefinition,
]);
