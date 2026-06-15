// resource-view kit — the single import surface. Describe a resource as a ResourceSchema, then drop in
// <ResourceTable> for a consistent rich grid and <ResourceDetailSheet> for a Notion-style show/edit panel.
// The records browser is the reference implementation of these patterns; this kit is how every other
// surface (voice, finance, people, connectors…) reaches the same bar without re-building it.
export { ResourceTable, type ResourceTableProps } from './ResourceTable'
export { ResourceDetailSheet, type ResourceDetailSheetProps, type DetailTab } from './ResourceDetailSheet'
export { DetailFields, type DetailFieldsProps } from './DetailFields'
export { FieldEditor, type FieldEditorProps } from './FieldEditor'
export { renderFieldValue, type RenderOpts } from './FieldValue'
export { buildColumns, type BuildColumnsOpts } from './columns'
export { useDetailParam, type DetailParam } from './useDetailParam'
export {
  readField,
  type ResourceField,
  type ResourceSchema,
  type ResourceSection,
  type EditController,
  type SemanticFieldType,
  type FieldDef,
} from './types'
export {
  toEditorString,
  fromEditorString,
  isInlineEditable,
  toSelectionArray,
  sameSelection,
  formatJsonForEdit,
  parseJsonInput,
  type EditParse,
} from './coerce'
