// 🟢 DOMAIN LAYER — Records Plane: formula field evaluation (§3.4).
//
// A `formula` field is a sandboxed JSONata expression over the record's field values (+ the already-computed
// relation/rollup values), evaluated on READ. JSONata has NO fs/net/proc access (the same rationale the
// workflow expression evaluator documents), so a user/agent-authored expression is safe to evaluate. A
// malformed or erroring formula renders as null — a bad formula must never break the detail read.
//
// Examples (the scope is the record's fields + computed values):
//   stage = "won" ? amount : 0        — conditional
//   lifetime_value * 1.1              — arithmetic
//   $sum(deals.amount)                — over a relation's linked records (JSONata built-in)
//
// DoS GUARD: JSONata runs ON the shared event loop, so an expensive author-supplied expression (deep
// recursion, a large cartesian product like `[1..1e9]`) would stall every other request on the process. The
// same per-AST-node timebox the workflow evaluator uses (`modules/workflows/domain/expression.ts`) caps wall
// clock + recursion depth so a hostile/accidental formula throws — caught here and rendered as null (fail
// closed) instead of wedging the loop. An expression-length cap rejects pathological inputs before compile.

import jsonata from 'jsonata';

/** Per-evaluation ceilings (mirrors the workflow evaluator). 1s wall is generous for a read-time formula over
 *  one record's fields; 500 nodes deep is far past any legitimate expression. The length cap fails a
 *  pathological expression before it even compiles. */
const FORMULA_TIMEOUT_MS = 1_000;
const FORMULA_MAX_DEPTH = 500;
const FORMULA_MAX_LENGTH = 10_000;

// JSONata 2.x looks up per-AST-node evaluation hooks from the expression environment under these Symbol keys.
// Binding a callback under them runs it on EVERY node entry/exit — the only way to interrupt a synchronous
// CPU-bound expression a blocked event loop would never let an outer timer fire on.
const JSONATA_ENTRY_HOOK = Symbol.for('jsonata.__evaluate_entry');
const JSONATA_EXIT_HOOK = Symbol.for('jsonata.__evaluate_exit');

/** Attach the JSONata stack-depth + wall-clock guard (the canonical `timeboxExpression` pattern). */
function timeboxExpression(expr: ReturnType<typeof jsonata>, timeoutMs: number, maxDepth: number): void {
  let depth = 0;
  const start = Date.now();
  const checkRunaway = (): void => {
    if (depth > maxDepth) {
      throw { code: 'U1001', message: 'Formula evaluation exceeded maximum stack depth', stack: new Error().stack };
    }
    if (Date.now() - start > timeoutMs) {
      throw { code: 'U1001', message: `Formula evaluation timed out (>${timeoutMs}ms)`, stack: new Error().stack };
    }
  };
  const e = expr as unknown as { assign: (name: symbol, fn: unknown) => void };
  e.assign(JSONATA_ENTRY_HOOK, () => { depth++; checkRunaway(); });
  e.assign(JSONATA_EXIT_HOOK, () => { depth--; checkRunaway(); });
}

/** Evaluate a record FORMULA expression against `scope` (the record's fields + computed values). Returns the
 *  value, or null on any parse/eval error OR a runaway (timeout/depth) — never throws, never wedges the loop. */
export async function evaluateFormula(expr: string, scope: Record<string, unknown>): Promise<unknown> {
  if (typeof expr !== 'string' || expr.length > FORMULA_MAX_LENGTH) return null;
  try {
    const compiled = jsonata(expr);
    timeboxExpression(compiled, FORMULA_TIMEOUT_MS, FORMULA_MAX_DEPTH);
    const v = await compiled.evaluate(scope);
    return v === undefined ? null : v;
  } catch {
    return null;
  }
}
