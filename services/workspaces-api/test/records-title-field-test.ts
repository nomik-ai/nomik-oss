// B1 Records Plane — title-field (record identity) PARITY gate (pure, no DB).
//
// `pickTitleFieldKey` (services/.../records/domain/fieldSchema.ts) picks the field the list path projects
// as `row.title` so every view shows WHAT a record is. It MUST stay in lockstep with the frontend
// `pickTitleField` (apps/workspace-web/src/shared/records-view/recordViews.ts) — the FE renders the title
// column from that same field, so if the two heuristics disagree the column header and the projected value
// drift apart. This gate and the FE recordViews.test.ts ("pickTitleField") encode the SAME case table:
// change one heuristic and its copy of this table fails. Keep the two tables identical.
//
//   node --import tsx test/records-title-field-test.ts   (or: pnpm test:records-title)

import { pickTitleFieldKey, overlayCanonicalSystemFields, CONTACT, DEAL, type FieldDef } from '../src/modules/records/domain/fieldSchema';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

// The shared contract: (fields) → identity key. IDENTICAL to recordViews.test.ts.
const CASES: { fields: FieldDef[]; expect: string | null; why: string }[] = [
  {
    fields: [
      { key: 'title', type: 'text', sortable: true },
      { key: 'stage', type: 'single_select', options: ['lead', 'won'], filterable: true },
      { key: 'close', type: 'date', sortable: true },
      { key: 'note', type: 'long_text' },
      { key: 'cat', type: 'single_select', options: ['x'] },
    ],
    expect: 'title', why: 'a name/title-keyed text field wins',
  },
  {
    fields: [
      { key: 'stage', type: 'single_select', options: ['lead', 'won'], filterable: true },
      { key: 'close', type: 'date', sortable: true },
    ],
    expect: 'stage', why: 'no text field → first promoted (sortable|filterable)',
  },
  {
    fields: [{ key: 'currency', type: 'text' }, { key: 'name', type: 'text' }],
    expect: 'name', why: 'a name/title key beats an earlier non-identity text field',
  },
  {
    fields: [{ key: 'amount', type: 'currency' }, { key: 'counterparty_name', type: 'text' }],
    expect: 'counterparty_name', why: 'first text field when no name/title key is present',
  },
  { fields: [], expect: null, why: 'a type with no fields → null' },
];

for (const c of CASES) {
  ok(pickTitleFieldKey(c.fields) === c.expect, `pickTitleFieldKey → ${c.expect} (${c.why})`);
}

// Anchor on the real system types so a schema reorder can't silently change the identity column.
ok(pickTitleFieldKey(CONTACT.fields) === 'name', 'CONTACT identity is `name`');
ok(pickTitleFieldKey(DEAL.fields) === 'title', 'DEAL identity is `title`');

// ── overlayCanonicalSystemFields — the drift guard: code pins a SYSTEM type's labels + promotion flags ──
// A workspace whose stored `contact` def drifted (email un-flagged, name unlabelled — exactly the records-
// display bug) is re-pinned to the canonical metadata on read, so the FE can never lose the column again.
{
  const stale: FieldDef[] = [
    { key: 'name', type: 'text' },                 // drifted: no label, not sortable
    { key: 'email', type: 'email' },               // drifted: not filterable → FE dropped the Email column
    { key: 'lead_source', type: 'text', label: 'Lead source', filterable: true }, // a user-added custom field
  ];
  const out = overlayCanonicalSystemFields('contact', true, stale);
  const byKey = Object.fromEntries(out.map((f) => [f.key, f]));
  ok(byKey.name.label === 'Name' && byKey.name.sortable === true, 'overlay pins canonical name (label "Name" + sortable)');
  ok(byKey.email.label === 'Email' && byKey.email.filterable === true, 'overlay pins canonical email (label "Email" + filterable) — restores the dropped column');
  ok(byKey.lead_source && byKey.lead_source.label === 'Lead source' && byKey.lead_source.filterable === true,
    'a user-added field on a system type is PRESERVED untouched');
  ok(out.length === 3, 'overlay does not add or drop fields (only re-pins metadata on matching keys)');
  // type/options/required/maxLength are field_schema-governed → never altered by the overlay.
  ok(byKey.email.type === 'email', 'overlay leaves field `type` (and other field_schema attrs) as stored');
}
ok(overlayCanonicalSystemFields('contact', false, [{ key: 'email', type: 'email' }])[0].filterable === undefined,
  'a NON-system type is never overlaid (custom types own their own field defs)');
ok(overlayCanonicalSystemFields('not_a_system_type', true, [{ key: 'x', type: 'text' }])[0].label === undefined,
  'an unknown system key passes through untouched');

console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
