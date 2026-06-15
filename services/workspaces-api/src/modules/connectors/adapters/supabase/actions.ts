// WS-CONNECTORS-SDK — Supabase connector action (PostgREST + RPC passthrough).
//
// Supabase is a query-builder, not a flat method API, so one op-dispatched tool
// covers its whole data surface: select / insert / update / upsert / delete on
// any table (+ filters/order/limit) and rpc() for any Postgres function. The
// service-role key bypasses RLS — full admin access to the project's data.

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionContext, ConnectorActionResult } from '../../types';
import { getSupabaseClient } from './client';

const filterSchema = z.object({
  column: z.string().min(1),
  op: z.string().min(1).describe('PostgREST operator: eq, neq, gt, gte, lt, lte, like, ilike, is, in, cs, cd, ov.'),
  value: z.unknown(),
});

const queryInput = z.object({
  op: z.enum(['select', 'insert', 'update', 'upsert', 'delete', 'rpc']),
  table: z.string().optional().describe('Table or view (required for every op except rpc).'),
  columns: z.string().optional().describe('Projection for the returned rows, e.g. "id,name,owner(email)". Default "*".'),
  values: z.unknown().optional().describe('Row object or array for insert/update/upsert.'),
  filters: z.array(filterSchema).optional().describe('Row filters for select/update/delete.'),
  order: z.object({ column: z.string().min(1), ascending: z.boolean().optional() }).optional(),
  limit: z.number().int().positive().optional(),
  single: z.boolean().optional().describe('Return one row instead of an array (.single()).'),
  fn: z.string().optional().describe('Postgres function name (op="rpc").'),
  args: z.record(z.string(), z.unknown()).optional().describe('Arguments for the rpc function.'),
});

export const supabaseQueryAction: ConnectorActionDefinition<z.infer<typeof queryInput>> = {
  name: 'query',
  description:
    'Query a Supabase project (PostgREST + RPC). `op` selects the operation. Table ops need `table`; ' +
    'select/update/delete accept `filters` ([{column, op, value}] using PostgREST operators); insert/upsert/' +
    'update take `values`; rpc takes `fn` + `args`. Examples — select: ' +
    '{op:"select", table:"orders", columns:"id,total", filters:[{column:"status", op:"eq", value:"paid"}], limit:50}; ' +
    'insert: {op:"insert", table:"leads", values:{email:"a@b.com"}}; ' +
    'update: {op:"update", table:"orders", values:{status:"shipped"}, filters:[{column:"id", op:"eq", value:42}]}; ' +
    'rpc: {op:"rpc", fn:"monthly_revenue", args:{month:"2026-05"}}. Reference: supabase.com/docs/reference/javascript.',
  inputSchema: queryInput,
  handler: async (input, ctx: ConnectorActionContext): Promise<ConnectorActionResult> => {
    const client = getSupabaseClient(ctx);
    const cols = input.columns ?? '*';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const applyFilters = (b: any) => {
      for (const f of input.filters ?? []) b = b.filter(f.column, f.op, f.value);
      return b;
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let builder: any;
    if (input.op === 'rpc') {
      if (!input.fn) throw new Error('supabase: rpc requires `fn`');
      builder = client.rpc(input.fn, input.args ?? {});
    } else {
      if (!input.table) throw new Error(`supabase: op "${input.op}" requires \`table\``);
      const from = client.from(input.table);
      switch (input.op) {
        case 'select': {
          builder = applyFilters(from.select(cols));
          if (input.order) builder = builder.order(input.order.column, { ascending: input.order.ascending ?? true });
          if (input.limit) builder = builder.limit(input.limit);
          if (input.single) builder = builder.single();
          break;
        }
        case 'insert': builder = from.insert(input.values as never).select(cols); break;
        case 'upsert': builder = from.upsert(input.values as never).select(cols); break;
        case 'update': builder = applyFilters(from.update(input.values as never)).select(cols); break;
        case 'delete': builder = applyFilters(from.delete()).select(cols); break;
      }
    }

    const { data, error } = await builder;
    if (error) throw new Error(`supabase ${input.op} failed: ${error.message ?? JSON.stringify(error)}`);
    return {
      data,
      widget: {
        schema: 'nomik.widget.v1',
        source: { connector: 'supabase', ref: `supabase.${input.op}` },
        blocks: [{ type: 'card.summary', title: `supabase ${input.op}${input.table ? ` · ${input.table}` : ''}`, body: '', footer: 'supabase' }],
      },
    };
  },
};

export const supabaseActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  supabaseQueryAction as ConnectorActionDefinition,
]);
