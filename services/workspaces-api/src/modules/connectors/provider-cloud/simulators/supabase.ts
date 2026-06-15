// 🟣 PROVIDER-CLOUD — Supabase data-plane simulator (PostgREST + RPC over /rest/v1).
//
// SDK-passthrough strategy. The REAL @supabase/supabase-js (postgrest-js) builds the
// request via global `fetch` (caught by the undici MockAgent), so this simulator must
// answer the EXACT PostgREST wire:
//   • GET  /rest/v1/<table>?select=…&<col>=op.value&order=…&limit=…  → JSON ARRAY of rows.
//       With Accept: application/vnd.pgrst.object+json (.single()) → bare OBJECT, or a
//       406 PGRST116 error when the result is not exactly one row.
//   • POST   /rest/v1/<table>           (insert/upsert; Prefer: return=representation,
//       resolution=merge-duplicates + ?on_conflict=col for upsert)            → ARRAY.
//   • PATCH  /rest/v1/<table>?<filters> (update; Prefer: return=representation) → ARRAY.
//   • DELETE /rest/v1/<table>?<filters> (delete; Prefer: return=representation) → ARRAY.
//   • POST   /rest/v1/rpc/<fn>          (rpc; body = args)                      → scalar/array.
// Errors are the PostgREST/Postgres body `{ code, message, details, hint }` with the
// real status (404 undefined table 42P01, 400 undefined column 42703, 409 unique
// violation 23505, 404 PGRST202 unknown rpc). The SDK throws PostgrestError on a
// non-2xx body, so a wrong shape self-verifies. Auth: Bearer service_role on the wire.
//
// Per-workspace mutable world from the SHARED business universe (_seed.ts): users,
// products, orders, order_items + the canonical customers/invoices (same ids/numbers/
// amounts as quickbooks/stripe/the bank). Writes mutate the world so a follow-up read
// sees them. Deterministic (no Date.now/Math.random — §_seed rule).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  isoDaysAgo,
  pick,
  uuidLike,
  CUSTOMERS,
  INVOICES,
  customerByKey,
} from '../../mock/providers/_seed';

// ── World model (mirrors the action-mock's faithful schema) ───────────────────

type Row = Record<string, unknown>;
interface ColumnDef { name: string; type: string; pk?: boolean; fk?: { table: string; column: string } }
interface Table { name: string; pkType: 'uuid' | 'bigint'; columns: ColumnDef[]; rows: Row[]; nextBigint?: number }
export interface SupabaseSimWorld { tables: Table[] }

const NAMES = ['Mara Cho', 'Devin Park', 'Lena Ruiz', 'Tom Becker', 'Dana Okafor', 'Sofia Romano', 'Sam Rivera', 'Priya Nair'];
const EMAILS = ['mara@acme.io', 'devin@globex.com', 'lena@initech.io', 'tom@brightfin.co', 'dana@verdantfarms.org', 'sofia@castello.it', 'sam@acme.io', 'priya@nimbusdata.com'];
const ORDER_STATUS = ['paid', 'paid', 'shipped', 'paid', 'pending', 'shipped', 'refunded', 'cancelled', 'paid', 'shipped'];

export function initSupabaseWorld(): SupabaseSimWorld {
  // users (uuid pk)
  const userRows: Row[] = NAMES.map((full_name, i) => ({
    id: uuidLike(i + 1), email: EMAILS[i], full_name, created_at: isoDaysAgo(300 - i * 20), is_active: i % 5 !== 4,
  }));

  // products (bigint pk)
  const productSeed = [
    { name: 'Cotton Tee', sku: 'TS-001', price: 24.0, stock: 142, category: 'apparel' },
    { name: 'Ceramic Mug', sku: 'MG-014', price: 14.5, stock: 8, category: 'home' },
    { name: 'Hardcover Notebook', sku: 'NB-220', price: 18.0, stock: 310, category: 'stationery' },
    { name: 'Enamel Pin', sku: 'CP-007', price: 6.5, stock: 0, category: 'accessories' },
    { name: 'Canvas Tote', sku: 'BG-031', price: 22.0, stock: 67, category: 'apparel' },
    { name: 'Sticker Pack', sku: 'ST-099', price: 4.0, stock: 540, category: 'accessories' },
  ];
  const productRows: Row[] = productSeed.map((p, i) => ({ id: i + 1, ...p, created_at: isoDaysAgo(200 - i * 10) }));

  // orders (bigint pk, FK user_id → users.id) + order_items (FK order_id, product_id)
  const orderRows: Row[] = [];
  const orderItemRows: Row[] = [];
  let itemId = 1;
  for (let i = 0; i < 10; i++) {
    const orderId = 1001 + i;
    const user = userRows[i % userRows.length];
    const status = ORDER_STATUS[i];
    const lineCount = (i % 2) + 1;
    let total = 0;
    for (let j = 0; j < lineCount; j++) {
      const product = pick(productRows, i + j) as { id: number; price: number };
      const quantity = (j + 1) + (i % 2);
      const unit_price = product.price;
      total += unit_price * quantity;
      orderItemRows.push({ id: itemId++, order_id: orderId, product_id: product.id, quantity, unit_price });
    }
    orderRows.push({ id: orderId, user_id: user.id, status, total: Math.round(total * 100) / 100, created_at: isoDaysAgo(60 - i * 5) });
  }

  // customers (uuid pk) — SHARED universe AR side; same names/ids as quickbooks/stripe.
  const customerRows: Row[] = CUSTOMERS.map((c, i) => ({
    id: uuidLike(2000 + i), name: c.name, domain: c.domain, contact_email: c.contactEmail,
    country: c.country, created_at: isoDaysAgo(365 - i * 30),
  }));

  // invoices (bigint pk) — canonical AR ledger (INV-2001…), identical numbers/amounts/statuses.
  const invoiceRows: Row[] = INVOICES.map((inv, i) => ({
    id: i + 1, number: inv.number, customer: customerByKey(inv.customerKey).name,
    amount_cents: inv.amountCents, status: inv.status, issued_at: isoDaysAgo(inv.issuedDaysAgo),
  }));

  const tables: Table[] = [
    {
      name: 'users', pkType: 'uuid',
      columns: [
        { name: 'id', type: 'uuid', pk: true }, { name: 'email', type: 'text' }, { name: 'full_name', type: 'text' },
        { name: 'created_at', type: 'timestamptz' }, { name: 'is_active', type: 'boolean' },
      ],
      rows: userRows,
    },
    {
      name: 'products', pkType: 'bigint', nextBigint: productRows.length + 1,
      columns: [
        { name: 'id', type: 'bigint', pk: true }, { name: 'name', type: 'text' }, { name: 'sku', type: 'text' },
        { name: 'price', type: 'numeric' }, { name: 'stock', type: 'integer' }, { name: 'category', type: 'text' }, { name: 'created_at', type: 'timestamptz' },
      ],
      rows: productRows,
    },
    {
      name: 'orders', pkType: 'bigint', nextBigint: 1001 + orderRows.length,
      columns: [
        { name: 'id', type: 'bigint', pk: true }, { name: 'user_id', type: 'uuid', fk: { table: 'users', column: 'id' } },
        { name: 'status', type: 'text' }, { name: 'total', type: 'numeric' }, { name: 'created_at', type: 'timestamptz' },
      ],
      rows: orderRows,
    },
    {
      name: 'order_items', pkType: 'bigint', nextBigint: itemId,
      columns: [
        { name: 'id', type: 'bigint', pk: true }, { name: 'order_id', type: 'bigint', fk: { table: 'orders', column: 'id' } },
        { name: 'product_id', type: 'bigint', fk: { table: 'products', column: 'id' } },
        { name: 'quantity', type: 'integer' }, { name: 'unit_price', type: 'numeric' },
      ],
      rows: orderItemRows,
    },
    {
      name: 'customers', pkType: 'uuid',
      columns: [
        { name: 'id', type: 'uuid', pk: true }, { name: 'name', type: 'text' }, { name: 'domain', type: 'text' },
        { name: 'contact_email', type: 'text' }, { name: 'country', type: 'text' }, { name: 'created_at', type: 'timestamptz' },
      ],
      rows: customerRows,
    },
    {
      name: 'invoices', pkType: 'bigint', nextBigint: invoiceRows.length + 1,
      columns: [
        { name: 'id', type: 'bigint', pk: true }, { name: 'number', type: 'text' }, { name: 'customer', type: 'text' },
        { name: 'amount_cents', type: 'bigint' }, { name: 'status', type: 'text' }, { name: 'issued_at', type: 'timestamptz' },
      ],
      rows: invoiceRows,
    },
  ];

  return { tables };
}

// ── Real PostgREST/Postgres error shapes ──────────────────────────────────────
// Body is `{ code, message, details, hint }`; the SDK throws PostgrestError on a
// non-2xx response with that body. Status codes match real PostgREST.

type PgErr = { code: string; message: string; details: string | null; hint: string | null };
function pgErr(code: string, message: string, details: string | null = null, hint: string | null = null): PgErr {
  return { code, message, details, hint };
}
function pgResponse(status: number, body: PgErr): SimResponse {
  return json(status, body);
}
const undefinedTable = (name: string): SimResponse =>
  pgResponse(404, pgErr('42P01', `relation "public.${name}" does not exist`));
const undefinedColumn = (name: string): SimResponse =>
  pgResponse(400, pgErr('42703', `column ${name.includes('.') ? name : `"${name}"`} does not exist`));
const uniqueViolation = (constraint: string, col: string, value: unknown): SimResponse =>
  pgResponse(409, pgErr('23505', `duplicate key value violates unique constraint "${constraint}"`, `Key (${col})=(${String(value)}) already exists.`));
const singularZeroOrMany = (rows: number): SimResponse =>
  pgResponse(406, pgErr(
    'PGRST116',
    'JSON object requested, multiple (or no) rows returned',
    `Results contain ${rows} rows, application/vnd.pgrst.object+json requires 1 row`,
    null,
  ));
const noRelationship = (parent: string, rel: string): SimResponse =>
  pgResponse(400, pgErr(
    'PGRST200',
    `Could not find a relationship between '${parent}' and '${rel}' in the schema cache`,
    `Searched for a foreign key relationship between '${parent}' and '${rel}' in the schema 'public', but no matches were found.`,
    `Verify that '${rel}' is a table or view and that a foreign key relationship to '${parent}' exists.`,
  ));
const unknownFunction = (fn: string): SimResponse =>
  pgResponse(404, pgErr(
    'PGRST202',
    `Could not find the function public.${fn} in the schema cache`,
    `Searched for the function public.${fn}, but no matches were found in the schema cache.`,
    'Verify that the function exists and that you have access to it.',
  ));
// ── Filtering / projection / ordering (faithful PostgREST subset) ─────────────

function getTable(w: SupabaseSimWorld, name: string): Table | undefined {
  return w.tables.find((t) => t.name === name);
}

function likeToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  let re = '^';
  for (const ch of pattern) {
    if (ch === '*' || ch === '%') re += '.*';
    else if (ch === '_') re += '.';
    else re += ch.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  re += '$';
  return new RegExp(re, caseInsensitive ? 'i' : '');
}

function parseInList(operand: string): string[] {
  const inner = operand.replace(/^\(/, '').replace(/\)$/, '');
  const out: string[] = [];
  let buf = '';
  let inQuote = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (ch === ',' && !inQuote) { out.push(buf); buf = ''; continue; }
    buf += ch;
  }
  out.push(buf);
  return out.map((s) => s.trim());
}

// Apply one PostgREST filter operator: "eq.paid", "gt.1003", "like.*Acme*",
// "in.(paid,shipped)", "is.null", or negated "not.eq.paid".
function matchFilter(value: unknown, expr: string): boolean {
  const [op, ...rest] = expr.split('.');
  if (op === 'not') return !matchFilter(value, rest.join('.'));
  const operand = rest.join('.');
  switch (op) {
    case 'eq': return String(value) === operand;
    case 'neq': return String(value) !== operand;
    case 'gt': return Number(value) > Number(operand);
    case 'gte': return Number(value) >= Number(operand);
    case 'lt': return Number(value) < Number(operand);
    case 'lte': return Number(value) <= Number(operand);
    case 'like': return value != null && likeToRegExp(operand, false).test(String(value));
    case 'ilike': return value != null && likeToRegExp(operand, true).test(String(value));
    case 'match': return value != null && new RegExp(operand).test(String(value));
    case 'imatch': return value != null && new RegExp(operand, 'i').test(String(value));
    case 'in': return parseInList(operand).includes(String(value));
    case 'is':
      if (operand === 'null') return value === null || value === undefined;
      if (operand === 'true') return value === true;
      if (operand === 'false') return value === false;
      return String(value) === operand;
    case 'cs': {
      const want = parseInList(operand.replace(/^\{/, '(').replace(/\}$/, ')'));
      const have = Array.isArray(value) ? value.map(String) : [String(value)];
      return want.every((wv) => have.includes(wv));
    }
    case 'cd': {
      const within = parseInList(operand.replace(/^\{/, '(').replace(/\}$/, ')'));
      const have = Array.isArray(value) ? value.map(String) : [String(value)];
      return have.every((h) => within.includes(h));
    }
    case 'fts': case 'plfts': case 'phfts': case 'wfts': {
      const query = operand.replace(/^\([^)]*\)/, '');
      const hay = String(value).toLowerCase();
      const lexemes = query.toLowerCase().split(/[&|]|<->|<\d+>/).map((t) => t.replace(/[^a-z0-9]/g, '').trim()).filter(Boolean);
      return lexemes.length > 0 && lexemes.every((l) => hay.includes(l));
    }
    default: return String(value) === expr;
  }
}

// Resolve a PostgREST `select` string into projected rows, nesting embedded
// relations + honouring renaming (`alias:col`) and casts (`col::type`). Returns
// `{ rows }` on success or `{ error }` (undefined column / no relationship).
function project(w: SupabaseSimWorld, table: Table, rows: Row[], select?: string): { rows?: Row[]; error?: SimResponse } {
  if (!select || select.trim() === '*') return { rows };
  const parts: string[] = [];
  let depth = 0;
  let buf = '';
  for (const ch of select) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(buf); buf = ''; } else buf += ch;
  }
  if (buf) parts.push(buf);
  const cols: { alias: string; col: string; cast?: string }[] = [];
  const embeds: { alias: string; rel: string; sub: string }[] = [];
  for (const raw of parts.map((p) => p.trim())) {
    const em = raw.match(/^(?:(\w+):)?(\w+)\((.*)\)$/);
    if (em) { embeds.push({ alias: em[1] ?? em[2], rel: em[2], sub: em[3] }); continue; }
    if (raw === '*') { cols.push({ alias: '*', col: '*' }); continue; }
    const cm = raw.match(/^(?:(\w+):)?([\w-]+)(?:::(\w+))?$/);
    if (cm) cols.push({ alias: cm[1] ?? cm[2], col: cm[2], cast: cm[3] });
    else cols.push({ alias: raw, col: raw });
  }
  const wantAll = cols.some((c) => c.col === '*') || cols.length === 0;
  const namedCols = cols.filter((c) => c.col !== '*');
  for (const c of namedCols) {
    if (!table.columns.some((tc) => tc.name === c.col)) return { error: undefinedColumn(c.col) };
  }
  const out: Row[] = [];
  for (const row of rows) {
    const o: Row = {};
    if (wantAll) Object.assign(o, row);
    for (const c of namedCols) {
      let v = row[c.col];
      if (c.cast === 'text' && v != null) v = String(v);
      o[c.alias] = v;
    }
    for (const e of embeds) {
      const relTable = w.tables.find((t) => t.name === e.rel);
      if (!relTable) return { error: noRelationship(table.name, e.rel) };
      const toOne = table.columns.find((c) => c.fk?.table === e.rel);
      const toMany = relTable.columns.find((c) => c.fk?.table === table.name);
      if (toOne) {
        const target = relTable.rows.find((r) => r[toOne.fk!.column] === row[toOne.name]);
        const sub = target ? project(w, relTable, [target], e.sub) : { rows: [] };
        if (sub.error) return { error: sub.error };
        o[e.alias] = target ? (sub.rows![0] ?? null) : null;
      } else if (toMany) {
        const pkCol = table.columns.find((c) => c.pk)!.name;
        const children = relTable.rows.filter((r) => r[toMany.name] === row[pkCol]);
        const sub = project(w, relTable, children, e.sub);
        if (sub.error) return { error: sub.error };
        o[e.alias] = sub.rows!;
      } else {
        return { error: noRelationship(table.name, e.rel) };
      }
    }
    out.push(o);
  }
  return { rows: out };
}

// Extract the column→expr filters from the query string. PostgREST encodes each
// filter as a repeated query param (`status=eq.paid`, `id=in.(1,2)`), plus the
// reserved params select/order/limit/offset/on_conflict/columns.
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns', 'and', 'or']);
function extractFilters(query: URLSearchParams): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of query.entries()) {
    if (RESERVED.has(k)) continue;
    out.push([k, v]);
  }
  return out;
}

function applyOrder(table: Table, rows: Row[], order: string | null): SimResponse | null {
  if (!order) return null;
  const terms = order.split(',').map((t) => {
    const [col, dir, nulls] = t.trim().split('.');
    return { col, desc: dir === 'desc', nullsFirst: nulls === 'nullsfirst' || (nulls === undefined && dir === 'desc') };
  });
  for (const t of terms) {
    if (!table.columns.some((c) => c.name === t.col)) return undefinedColumn(t.col);
  }
  rows.sort((a, b) => {
    for (const t of terms) {
      const av = a[t.col]; const bv = b[t.col];
      const an = av === null || av === undefined; const bn = bv === null || bv === undefined;
      if (an || bn) {
        if (an && bn) continue;
        return an ? (t.nullsFirst ? -1 : 1) : (t.nullsFirst ? 1 : -1);
      }
      if (av === bv) continue;
      const cmp = (av as never) < (bv as never) ? -1 : 1;
      return t.desc ? -cmp : cmp;
    }
    return 0;
  });
  return null;
}

// Is this a singular request (.single())? The SDK sets Accept: vnd.pgrst.object+json.
function isSingular(req: SimRequest): boolean {
  const accept = req.headers['accept'] ?? '';
  return accept.includes('application/vnd.pgrst.object+json');
}
function wantsRepresentation(req: SimRequest): boolean {
  const prefer = req.headers['prefer'] ?? '';
  return /return=representation/.test(prefer);
}

// Validate filter columns exist; returns an error response or null.
function validateFilterColumns(table: Table, filters: Array<[string, string]>): SimResponse | null {
  for (const [col] of filters) {
    if (!table.columns.some((c) => c.name === col)) return undefinedColumn(col);
  }
  return null;
}

function filteredRows(table: Table, filters: Array<[string, string]>): Row[] {
  let rows = [...table.rows];
  for (const [col, expr] of filters) rows = rows.filter((r) => matchFilter(r[col], expr));
  return rows;
}

// Wrap an array result either as the array, or — for a singular request — the bare
// object (200) / PGRST116 (406) per real PostgREST semantics.
function arrayOrSingular(req: SimRequest, status: number, rows: Row[]): SimResponse {
  if (isSingular(req)) {
    if (rows.length === 1) return json(200, rows[0]);
    return singularZeroOrMany(rows.length);
  }
  return json(status, rows);
}

// ── RPC functions (read-ish seeded set, matches the action-mock) ──────────────

function runRpc(w: SupabaseSimWorld, fn: string, args: Record<string, unknown>): SimResponse {
  const orders = getTable(w, 'orders')!.rows;
  const products = getTable(w, 'products')!.rows;
  const users = getTable(w, 'users')!.rows;
  switch (fn) {
    case 'get_revenue_by_month': {
      const byMonth = new Map<string, number>();
      for (const o of orders) {
        if (o.status !== 'paid' && o.status !== 'shipped') continue;
        const month = String(o.created_at).slice(0, 7);
        byMonth.set(month, (byMonth.get(month) ?? 0) + Number(o.total));
      }
      const result = [...byMonth.entries()].sort().map(([month, revenue]) => ({ month, revenue: Math.round(revenue * 100) / 100 }));
      return json(200, result);
    }
    case 'count_active_users':
      return json(200, users.filter((u) => u.is_active === true).length);
    case 'low_stock_products': {
      const threshold = Number(args?.threshold ?? 25);
      return json(200, products.filter((p) => Number(p.stock) < threshold).map((p) => ({ id: p.id, name: p.name, stock: p.stock })));
    }
    default:
      return unknownFunction(fn);
  }
}

// ── Router ────────────────────────────────────────────────────────────────────

function authError(): SimResponse {
  // PostgREST/Supabase auth failure is a JWT error body, also `{ code, message, … }`.
  return pgResponse(401, pgErr('PGRST301', 'JWT expired', null, null));
}

export function supabaseSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'supabase', initSupabaseWorld);
  const { method, path, query } = req;

  // RPC: POST /rest/v1/rpc/<fn>
  const rpc = path.match(/^\/rest\/v1\/rpc\/([^/]+)$/);
  if (rpc) {
    if (method !== 'POST') return pgResponse(405, pgErr('PGRST', 'Method not allowed', null, null));
    return runRpc(w, rpc[1], parseBody(req) as Record<string, unknown>);
  }

  // Table ops: /rest/v1/<table>
  const tableMatch = path.match(/^\/rest\/v1\/([^/]+)$/);
  if (!tableMatch) {
    return pgResponse(404, pgErr('PGRST', `Unrecognized request URL (${method}: ${path}).`, null, null));
  }
  const tableName = decodeURIComponent(tableMatch[1]);
  const table = getTable(w, tableName);
  if (!table) return undefinedTable(tableName);

  const select = query.get('select') ?? undefined;
  const filters = extractFilters(query);
  const filterErr = validateFilterColumns(table, filters);
  if (filterErr) return filterErr;
  const pkCol = table.columns.find((c) => c.pk)!.name;

  if (method === 'GET') {
    let rows = filteredRows(table, filters);
    const ordered = applyOrder(table, rows, query.get('order'));
    if (ordered) return ordered;
    const offset = query.get('offset');
    if (offset) rows = rows.slice(Number(offset));
    const limit = query.get('limit');
    if (limit) rows = rows.slice(0, Number(limit));
    const projected = project(w, table, rows, select);
    if (projected.error) return projected.error;
    return arrayOrSingular(req, 200, projected.rows!);
  }

  if (method === 'POST') {
    // INSERT or UPSERT (Prefer: resolution=merge-duplicates). Body is a single
    // object or an array of objects.
    const body = parseBody(req);
    const rowsIn: Row[] = Array.isArray(body) ? (body as Row[]) : [body as Row];
    const prefer = req.headers['prefer'] ?? '';
    const isUpsert = /resolution=merge-duplicates/.test(prefer);
    const onConflict = query.get('on_conflict') ?? undefined;
    const inserted: Row[] = [];
    for (const values of rowsIn) {
      // Validate every provided column exists.
      for (const k of Object.keys(values)) {
        if (!table.columns.some((c) => c.name === k)) return undefinedColumn(k);
      }
      // UPSERT: merge into a matching row on the conflict column (default pk).
      if (isUpsert) {
        const conflictCol = onConflict ?? pkCol;
        if (values[conflictCol] !== undefined) {
          const existing = table.rows.find((r) => String(r[conflictCol]) === String(values[conflictCol]));
          if (existing) {
            Object.assign(existing, values);
            inserted.push(existing);
            continue;
          }
        }
      }
      const row: Row = { ...values };
      if (row[pkCol] === undefined) {
        if (table.pkType === 'uuid') row[pkCol] = uuidLike(table.rows.length + 5000);
        else { const next = table.nextBigint ?? table.rows.length + 1; row[pkCol] = next; table.nextBigint = next + 1; }
      } else if (!isUpsert && table.rows.some((r) => String(r[pkCol]) === String(row[pkCol]))) {
        return uniqueViolation(`${table.name}_pkey`, pkCol, row[pkCol]);
      }
      if (table.columns.some((c) => c.name === 'created_at') && row.created_at === undefined) {
        row.created_at = isoDaysAgo(0);
      }
      table.rows.push(row);
      inserted.push(row);
    }
    // Without Prefer: return=representation a real INSERT returns 201 + empty body;
    // the adapter always chains .select() so representation is requested. Honour both.
    if (!wantsRepresentation(req) && !select) return json(201, null);
    const projected = project(w, table, inserted, select);
    if (projected.error) return projected.error;
    return arrayOrSingular(req, 201, projected.rows!);
  }

  if (method === 'PATCH') {
    const values = parseBody(req) as Row;
    for (const k of Object.keys(values)) {
      if (!table.columns.some((c) => c.name === k)) return undefinedColumn(k);
    }
    const updated: Row[] = [];
    for (const row of table.rows) {
      if (filters.every(([col, expr]) => matchFilter(row[col], expr))) {
        Object.assign(row, values);
        updated.push(row);
      }
    }
    if (!wantsRepresentation(req) && !select) return json(200, null);
    const projected = project(w, table, updated, select);
    if (projected.error) return projected.error;
    return arrayOrSingular(req, 200, projected.rows!);
  }

  if (method === 'DELETE') {
    const removed: Row[] = [];
    table.rows = table.rows.filter((row) => {
      const match = filters.every(([col, expr]) => matchFilter(row[col], expr));
      if (match) removed.push(row);
      return !match;
    });
    if (!wantsRepresentation(req) && !select) return json(200, null);
    const projected = project(w, table, removed, select);
    if (projected.error) return projected.error;
    return arrayOrSingular(req, 200, projected.rows!);
  }

  return pgResponse(405, pgErr('PGRST', 'Method not allowed', null, null));
}
