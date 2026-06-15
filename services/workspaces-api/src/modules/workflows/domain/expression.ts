// 🟢 DOMAIN LAYER — workflow expression evaluator.
//
// Two surfaces:
//   1. `interpolate(template, ctx)`  — replaces `${expr}` placeholders in
//      strings (workflow inputs, board_task title/details, etc.).
//   2. `evaluate(expr, ctx)`         — evaluates a bare expression (used
//      for branch.cases[].when, when/guards, transform.expression,
//      output bindings).
//
// Why JSONata over arbitrary JS:
//   - Sandboxed by default (no fs/net/proc access).
//   - Industry-standard query language for JSON (used by Zapier, Camel,
//     n8n-style flows). Agents already know it from the broader ecosystem.
//   - Cheap compile + evaluate; no codegen.
//
// Context shape — what's addressable in every workflow expression:
//   inputs.<name>            → workflow input values (typed via InputSpecSchema)
//   steps.<id>.output        → return value of a completed step
//   steps.<id>.outcome       → step-kind-specific outcome marker
//   steps.<id>.decision      → 'approved' | 'denied' | 'timed_out' (approval)
//   steps.<id>.payload       → event payload (wait kind=event)
//   steps.<id>.error         → { message } when a step failed
//   run.id                   → 'wfr_...'
//   run.workflow_id          → 'wf_...'
//   run.version              → integer
//   ws                       → workspaceId (UUID, useful in NATS subjects)
//   now                      → ISO timestamp at evaluation time

import jsonata from 'jsonata';

/** Per-evaluation ceilings for an author-supplied JSONata expression. JSONata
 *  runs ON the shared event loop, so an expensive expression (deep recursion, a
 *  large cartesian product) can stall every other request. The timebox below
 *  caps wall-clock + AST recursion depth so a hostile/accidental expression
 *  throws instead of wedging the loop. 1s is generous for the legitimate
 *  guard/output/transform expressions workflows actually use. */
const EXPRESSION_TIMEOUT_MS = 1_000;
const EXPRESSION_MAX_DEPTH = 500;

// JSONata's internal per-AST-node evaluation hooks are looked up from the
// expression environment under these Symbol keys (jsonata 2.x). Binding a
// callback under them runs it on EVERY node entry/exit, which is how the
// timebox catches a synchronous CPU-bound expression an outer Promise.race
// timer could never interrupt (a blocked event loop never reaches the timer).
const JSONATA_ENTRY_HOOK = Symbol.for('jsonata.__evaluate_entry');
const JSONATA_EXIT_HOOK = Symbol.for('jsonata.__evaluate_exit');

/** Attach the JSONata stack-depth + wall-clock guard (the canonical
 *  `timeboxExpression` pattern, ported to the 2.x Symbol-keyed hooks). */
function timeboxExpression(expr: ReturnType<typeof jsonata>, timeoutMs: number, maxDepth: number): void {
  let depth = 0;
  const start = Date.now();
  const checkRunaway = (): void => {
    if (depth > maxDepth) {
      throw { code: 'U1001', message: 'Expression evaluation exceeded maximum stack depth', stack: new Error().stack };
    }
    if (Date.now() - start > timeoutMs) {
      throw { code: 'U1001', message: `Expression evaluation timed out (>${timeoutMs}ms)`, stack: new Error().stack };
    }
  };
  const e = expr as unknown as { assign: (name: symbol, fn: unknown) => void };
  e.assign(JSONATA_ENTRY_HOOK, () => { depth++; checkRunaway(); });
  e.assign(JSONATA_EXIT_HOOK, () => { depth--; checkRunaway(); });
}

export interface ExpressionContext {
  inputs: Record<string, unknown>;
  steps: Record<
    string,
    {
      output?: unknown;
      outcome?: string;
      decision?: string;
      payload?: unknown;
      error?: { message: string };
    }
  >;
  run: { id: string; workflow_id: string; version: number };
  ws: string;
  now?: string;
}

/** Strip a single set of `${...}` braces around a whole-string expression so
 *  callers can pass either `${x}` (a single var ref) or `x.y[0]` (raw JSONata)
 *  with identical semantics. Defensive — JSONata also tolerates the strip. */
function unwrap(expr: string): string {
  const m = expr.match(/^\$\{(.*)\}$/s);
  return m ? m[1] : expr;
}

/** Evaluate a bare JSONata expression against the run context. */
export async function evaluate(expr: string, ctx: ExpressionContext): Promise<unknown> {
  const ctxData = {
    inputs: ctx.inputs ?? {},
    steps: ctx.steps ?? {},
    run: ctx.run,
    ws: ctx.ws,
    now: ctx.now ?? new Date().toISOString(),
  };
  // Pass the context as BOTH the root document (so the documented convention
  // `inputs.x` / `steps.y.output` resolves unprefixed) AND as $-bindings (so an
  // explicit `$inputs.x` also works). This replaces a regex that string-munged
  // every `inputs|steps|run|ws|now` token → `$…` to fake binding access — it
  // also rewrote those words INSIDE string literals + nested property names,
  // corrupting them (e.g. a transform emitting "the run is now done" became
  // "the $run is $now done"). Compiling once (the prior code compiled twice and
  // discarded the first) is the lean bonus.
  const compiled = jsonata(unwrap(expr));
  // Cap runaway author-supplied expressions so they can't stall the shared event
  // loop (the when-guard + top-level outputs evaluate OUTSIDE the per-step timeout
  // wrapper). Applied to ALL evaluations — guards, outputs, transforms, branch
  // cases — so there's one place the ceiling is enforced.
  timeboxExpression(compiled, EXPRESSION_TIMEOUT_MS, EXPRESSION_MAX_DEPTH);
  return compiled.evaluate(ctxData, ctxData);
}

/** Evaluate to a boolean — anything not strictly true is false. */
export async function evaluateBool(expr: string, ctx: ExpressionContext): Promise<boolean> {
  const v = await evaluate(expr, ctx);
  return v === true;
}

/** Replace every `${...}` occurrence inside a string template. Non-string
 *  inputs are passed through verbatim. Used at the boundary where the
 *  runner materializes step inputs (board_task.title, etc.). */
export async function interpolate(template: unknown, ctx: ExpressionContext): Promise<unknown> {
  if (typeof template !== 'string') return template;
  // Fast path: no `${` in the string → return as-is.
  if (!template.includes('${')) return template;

  // Whole-value placeholder: the entire string is exactly one `${expr}` with no
  // surrounding text → return the evaluated value with its NATIVE type (number,
  // bool, object, array), not stringified. This is the GitHub-Actions / n8n
  // convention and is what lets `amount: "${inputs.amount_cents}"` reach a
  // connector action as the integer 10000 (Stripe's amount) rather than the
  // string "10000". (The `[^}]` guard keeps parity with the mixed-path loop
  // below, which also treats the first `}` as the placeholder terminator.)
  const whole = /^\$\{([^}]*)\}$/.exec(template);
  if (whole) return await evaluate(whole[1], ctx);

  const parts: string[] = [];
  let i = 0;
  while (i < template.length) {
    const start = template.indexOf('${', i);
    if (start === -1) {
      parts.push(template.slice(i));
      break;
    }
    if (start > i) parts.push(template.slice(i, start));
    // Find matching brace (no nesting; ${} is one level).
    const end = template.indexOf('}', start + 2);
    if (end === -1) {
      parts.push(template.slice(start));
      break;
    }
    const expr = template.slice(start + 2, end);
    const v = await evaluate(expr, ctx);
    parts.push(v === undefined || v === null ? '' : String(v));
    i = end + 1;
  }
  return parts.join('');
}

/** Recursively interpolate every string value in an object/array. Leaves
 *  numbers, booleans, nulls untouched. Used to materialize step.inputs +
 *  step config before dispatching the handler. */
export async function interpolateDeep(value: unknown, ctx: ExpressionContext): Promise<unknown> {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const v of value) out.push(await interpolateDeep(v, ctx));
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = await interpolateDeep(v, ctx);
    return out;
  }
  if (typeof value === 'string') return await interpolate(value, ctx);
  return value;
}
