// next-UX records-plane B2 · U1 — the inline cell EDITOR shell (one control per SemanticFieldType, commit
// on Enter/blur, cancel on Esc, gridcell focus-restore + done-guard, the multi_select chip popover).
//
// CONVERGED 2026-06-13 — this shell now lives ONCE, in the shared resource-view kit
// (src/shared/resource-view/FieldEditor.tsx), so the records grid AND every other resource surface share a
// single editor. This module re-exports it under the records names so the callers (fieldCell.tsx,
// RecordDetailDrawer.tsx) keep importing `CellEditor` from `./fieldEditor` unchanged. The kit editor covers
// the exact same type set CellEditor ever saw (single_select · multi_select · the generic date/text/number
// input); relation/rollup/formula/file/rich_text/json never reach it (isInlineEditable excludes them and
// the detail drawer renders them specially).
export { FieldEditor as CellEditor, type FieldEditorProps as CellEditorProps } from '@/shared/resource-view/FieldEditor'
