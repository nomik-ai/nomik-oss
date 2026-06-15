// 🔵 APPLICATION — generic HTTP passthrough for REST connectors.
//
// The connectors with no official SDK wrap their provider in a thin fetch
// client that exposes one uniform seam: `request(path, { method, body, query })`
// returning parsed JSON (and throwing on non-2xx). For those, a single
// passthrough action lets the agent reach ANY endpoint of the provider's REST
// API — full coverage, one tool, self-maintaining — exactly like the SDK
// passthrough does for SDK-backed connectors.
//
// The connector keeps owning auth + base URL + error parsing inside its client;
// this helper only forwards the agent's {path, method, query, body}.

import { z } from 'zod';
import type {
  ConnectorActionContext,
  ConnectorActionDefinition,
  ConnectorActionResult,
} from './types';

/** The uniform fetch seam every REST connector's client exposes. */
export interface RestClient {
  request: <T = unknown>(
    path: string,
    init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal },
  ) => Promise<T>;
}

export const restPassthroughInput = z.object({
  path: z.string().min(1).describe('API path with leading slash (e.g. "/v2/transactions"); put resource ids inline.'),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional().describe('HTTP method; defaults to GET.'),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('Query-string parameters.'),
  body: z.unknown().optional().describe('JSON request body for write methods.'),
});

export type RestPassthroughInput = z.infer<typeof restPassthroughInput>;

export interface RestPassthroughOptions<C extends RestClient> {
  /** Connector kind, for the widget's `source.connector`. */
  kind: string;
  /** Action name; defaults to `request` → tool `<kind>.request`. */
  name?: string;
  /** Description fed to the agent's tool catalog. MUST name the base URL/host
   *  and give example paths — it is the only thing steering the model across
   *  the provider's REST surface. */
  description: string;
  /** Resolve the connector's fetch client from the action context. */
  getClient: (ctx: ConnectorActionContext) => C;
}

/** Build a single generic HTTP-passthrough action for a REST connector. */
export function makeRestPassthroughAction<C extends RestClient>(
  opts: RestPassthroughOptions<C>,
): ConnectorActionDefinition<RestPassthroughInput> {
  const name = opts.name ?? 'request';
  return {
    name,
    description: opts.description,
    inputSchema: restPassthroughInput,
    handler: async (input, ctx: ConnectorActionContext): Promise<ConnectorActionResult> => {
      const client = opts.getClient(ctx);
      const data = await client.request(input.path, {
        method: input.method,
        body: input.body,
        query: input.query as Record<string, string | number | undefined> | undefined,
        signal: ctx.signal, // dispatcher's timeout → aborts the adapter's fetch
      });
      const verb = input.method ?? 'GET';
      return {
        data,
        widget: {
          schema: 'nomik.widget.v1',
          source: { connector: opts.kind, ref: `${opts.kind}.request` },
          blocks: [{ type: 'card.summary', title: `${verb} ${input.path}`, body: '', footer: opts.kind }],
        },
      };
    },
    // Standing-grant / mandate scope for passthrough writes: the HTTP method IS
    // the verb. GET/HEAD bypass the gate upstream (read-verb split in risk.ts);
    // POST/PUT/PATCH are a 'write'; DELETE is 'admin' (its own grant scope — a
    // write grant must not authorize deletes). Without this, grants AND mandates
    // were inert for every REST-passthrough connector (qonto/wise/brex/…).
    classifyVerb: (input: RestPassthroughInput): string | null => {
      const m = (input.method ?? 'GET').toUpperCase();
      if (m === 'GET' || m === 'HEAD') return 'read';
      if (m === 'DELETE') return 'admin';
      return 'write';
    },
  };
}
