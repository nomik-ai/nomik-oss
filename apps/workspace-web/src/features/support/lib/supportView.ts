// Support module schema (next-UX P6, SMB-SUITE-SPEC §5) — the ONLY module-specific records contract left:
// the `ticket` object_type's field definitions + the define-type payload its one-click "Enable Support"
// setup posts. The table, formatter, forms, sort, timeline are all the SHARED RecordsSurface /
// @/shared/records-view — see docs/specs/RECORDS-SUITE-UNIFICATION-SPEC.md. No React, no I/O — unit-tested.
import type { FieldDef } from '@/shared/records-view/types'

// The ticket model. subject/requester/status/priority are promoted → they ride the list path; assignee is
// document-only (shown in the detail form).
export const TICKET_FIELDS: readonly FieldDef[] = [
  { key: 'subject', type: 'text', label: 'Subject', required: true, maxLength: 200, sortable: true },
  { key: 'requester', type: 'text', label: 'Requester', maxLength: 200, sortable: true },
  { key: 'status', type: 'single_select', label: 'Status', options: ['open', 'pending', 'solved', 'closed'], filterable: true },
  { key: 'priority', type: 'single_select', label: 'Priority', options: ['low', 'normal', 'high', 'urgent'], filterable: true },
  { key: 'assignee', type: 'text', label: 'Assignee', maxLength: 200 },
]

// The minimal payload to register the ticket type through the public define-type endpoint.
export function ticketTypeDefinition() {
  return { key: 'ticket', label: 'Ticket', fields: TICKET_FIELDS }
}
