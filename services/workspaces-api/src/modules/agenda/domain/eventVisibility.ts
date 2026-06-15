// 🟢 DOMAIN LAYER — Agenda free-busy masking (AGENDA-SURFACE.md §6.2).
//
// The calendar analogue of `canViewMessage` (packages/platform/src/events/messaging.ts) +
// its in-sandbox mirror. A personal-calendar event (synced from a principal-bound binding)
// carries `audience = {mode:'scoped', visibleTo:[ownerPrincipalId]}`; everyone else in a
// shared space sees it only as an opaque "busy" block. The predicate is PURE and stateless
// so it can run on every read seam (the workspaces-api egress here; an in-sandbox mirror
// later if agents read the agenda inside the sandbox). Masking is applied SERVER-SIDE before
// egress — never by hiding in the client.

import type { EventAudience } from './types';

/** Validate the JSONB `audience` column into a typed EventAudience (or null = public-in-space). */
export function parseAudience(raw: unknown): EventAudience | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as { mode?: unknown; visibleTo?: unknown };
  if (o.mode !== 'scoped') return null;
  const visibleTo = Array.isArray(o.visibleTo)
    ? o.visibleTo.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  return { mode: 'scoped', visibleTo };
}

/**
 * Can this viewer see the event's DETAILS (title, attendees, location)?
 *   - no audience / not scoped → public-in-space → yes
 *   - scoped + no viewer (autonomous agent, actingPrincipalId=null) → NO (fail-closed)
 *   - scoped + viewer in visibleTo → yes
 *   - scoped + viewer is the source owner → yes (never mask your own calendar from yourself)
 *   - otherwise → no (project to a busy block)
 */
export function canViewEventDetail(
  viewerPrincipalId: string | null | undefined,
  ev: { readonly audience?: EventAudience | null; readonly sourcePrincipalId?: string | null },
): boolean {
  const aud = ev.audience;
  if (!aud || aud.mode !== 'scoped') return true; // public-in-space (channel-wide analogue)
  if (!viewerPrincipalId) return false; // fail-closed
  if (aud.visibleTo.includes(viewerPrincipalId)) return true;
  return !!ev.sourcePrincipalId && ev.sourcePrincipalId === viewerPrincipalId; // owner always sees own
}

/** The opaque title shown for a masked (not-entitled) personal event. */
export const MASKED_TITLE = '(busy)';
