// A goal described for the shared resource-view kit. The peek inline-edits the three fields a human owns
// directly (title · detail · status); metric/boundary/verdict are server-derived or structured and stay on
// the full Goal HUB (the peek's expand opens it). The editable set is gated by GOAL_EDITABLE.
import type { ResourceSchema } from '@/shared/resource-view'
import type { Goal } from '../api/types'

export function goalSchema(): ResourceSchema<Goal> {
  return {
    getId: (g) => g.id,
    getTitle: (g) => g.title,
    getValue: (g, f) => (g as unknown as Record<string, unknown>)[f.key],
    fields: [
      { key: 'title', type: 'text', label: 'Title' },
      { key: 'detail', type: 'long_text', label: 'Detail' },
      { key: 'status', type: 'single_select', label: 'Status', options: ['proposed', 'active', 'blocked', 'done', 'abandoned'], tones: { proposed: 'secondary', active: 'success', blocked: 'warning', done: 'outline', abandoned: 'destructive' } },
      { key: 'kind', type: 'single_select', label: 'Kind', options: ['goal', 'project'] },
      { key: 'createdAt', type: 'datetime', label: 'Created' },
      { key: 'updatedAt', type: 'datetime', label: 'Updated' },
      { key: 'closedAt', type: 'datetime', label: 'Closed' },
    ],
    sections: [
      { title: 'Goal', fields: ['title', 'detail', 'status', 'kind'] },
      { title: 'Timeline', fields: ['createdAt', 'updatedAt', 'closedAt'], collapsed: true },
    ],
  }
}

/** The fields a human edits inline from the peek (the rest is read-only / lives on the HUB). */
export const GOAL_EDITABLE = new Set(['title', 'detail', 'status'])
