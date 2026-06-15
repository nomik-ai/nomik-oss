// next-UX records-plane B2 · U1 — the PURE inline-edit coercion (stored value ⇄ editor string, per
// SemanticFieldType): currency dollars↔minor units, datetime-local↔RFC-3339, integer rounding, the
// multi_select selection helpers, and the json read/parse round-trip.
//
// CONVERGED 2026-06-13 — this logic now lives ONCE, in the shared resource-view kit
// (src/shared/resource-view/coerce.ts), so the records browser AND every other resource surface
// (voice/finance/people/…) share a single write-path implementation. This module re-exports it so the
// records callers (fieldEditor.tsx, fieldCell.tsx, RecordDetailDrawer.tsx) keep importing `./fieldEdit`
// unchanged. The behaviour is pinned identical by both fieldEdit.test.ts (here) and coerce.test.ts (kit).
export {
  toEditorString,
  fromEditorString,
  isInlineEditable,
  toSelectionArray,
  sameSelection,
  formatJsonForEdit,
  parseJsonInput,
  type EditParse,
} from '@/shared/resource-view/coerce'
