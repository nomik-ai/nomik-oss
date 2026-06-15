// test:context-flywheel (B4) — the discover-&-connect flywheel + the living-context daily delta.
//
// Hermetic (no DB): the substance of B4 is three pure/DI units —
//   1. SaaS discovery — a swept sender set → the tools you pay for (active vs dormant) + connectable mapping.
//   2. Context deltas — the daily diff of fresh discovery vs persisted contexts → born/grows/supersedes/decays.
//   3. The connect-more flywheel — connecting a tool enriches its context (≥1 connect acted on).
// applyDeltas persists each delta through a FAKE store (born→create · grows/supersedes→update · decays→close).
//
//   tsx test/context-flywheel-test.ts

import { discoverSaasTools, mapDomainToConnector } from '../src/modules/context/application/SaasDiscovery';
import { computeContextDeltas, applyDeltas, connectEnrichmentDelta, type ContextStorePort } from '../src/modules/context/application/ContextDelta';
import type { SenderProfile } from '../src/modules/context/domain/sweep';
import type { ContextRow, DiscoveredContext } from '../src/modules/context/domain/types';
import type { CreateContextInput, UpdateContextPatch } from '../src/modules/context/domain/ContextRepository';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;
function sender(p: Partial<SenderProfile> & Pick<SenderProfile, 'domain' | 'role'>): SenderProfile {
  return {
    email: `x@${p.domain}`, emails: [`x@${p.domain}`], name: p.domain, inbound: 5, outbound: 0, replied: false,
    bulk: true, firstSeen: NOW - 400 * DAY, lastSeen: NOW - DAY, sensitivity: 'normal', bucket: 'business',
    human: false, noise: false, priority: 1, ...p,
  };
}

void (async () => {
// ── SaaS discovery ───────────────────────────────────────────────────────────
console.log('\n# SaaS discovery — active vs dormant + connectable');
{
  ok(mapDomainToConnector('stripe.com') === 'stripe', 'stripe.com → stripe connector');
  ok(mapDomainToConnector('billing.stripe.com') === 'stripe', 'a subdomain maps to the root connector');
  ok(mapDomainToConnector('randomtool.io') === null, 'an unknown domain → no connector');

  const senders: SenderProfile[] = [
    sender({ domain: 'stripe.com', role: 'organization', sensitivity: 'financial', lastSeen: NOW - 3 * DAY }),     // active, connectable
    sender({ domain: 'webflow.com', role: 'organization', sensitivity: 'financial', lastSeen: NOW - 270 * DAY }),  // dormant, billing (no connector)
    sender({ domain: 'friend.com', role: 'person', bulk: false, lastSeen: NOW - DAY }),                            // a person — not a tool
    sender({ domain: 'newsletter.io', role: 'bulk', sensitivity: 'normal', lastSeen: NOW - DAY }),                 // bulk noise, no billing/connector — not a tool
  ];
  const tools = discoverSaasTools(senders, NOW);
  ok(tools.length === 2, 'two SaaS tools found (stripe + webflow); the person + plain newsletter are not tools');
  const stripe = tools.find((t) => t.domain === 'stripe.com')!;
  ok(stripe.status === 'active' && stripe.connectorKind === 'stripe' && stripe.spend, 'Stripe = active, connectable, paid');
  const webflow = tools.find((t) => t.domain === 'webflow.com')!;
  ok(webflow.status === 'dormant' && webflow.connectorKind === null, 'Webflow = dormant ("still charging you?"), no connector but still surfaced');
  ok(tools[0].domain === 'stripe.com', 'active + connectable ranks first');
}

// ── Context deltas — the daily diff (born/grows/supersedes/decays) ───────────
console.log('\n# context deltas — born / grows / supersedes / decays');
function ctx(id: string, label: string, status: ContextRow['status'], discovery: Record<string, unknown>): ContextRow {
  return {
    id, label, kind: 'venture', status, ownerPrincipalId: 'owner', sensitivityDefault: 'normal', confidence: 0.6,
    workspaceRef: null, mergedInto: null, discovery, validFrom: '', validTo: null, createdAt: '', updatedAt: '',
  };
}
function disc(label: string, size: number, emails: string[], kind: DiscoveredContext['kind'] = 'venture'): DiscoveredContext {
  const people = emails.map((email) => ({ name: email, email, domain: email.split('@')[1] ?? '' }));
  return { kind, label, people, emails, weight: size, size, confidence: 0.7, signature: { domains: [], hasOwnCompany: false, hasSchool: false, humanShare: 0 } };
}
{
  const existing: ContextRow[] = [
    ctx('c-nomik', 'Nomik', 'active', { size: 5, lastSeen: NOW - 2 * DAY, emails: ['a@example.com', 'b@example.com'] }),
    ctx('c-acme', 'Acme', 'active', { size: 4, lastSeen: NOW - 2 * DAY, emails: ['x@acme.co', 'y@acme.co'] }),       // will be superseded (renamed)
    ctx('c-datlas', 'Datlas', 'active', { size: 3, lastSeen: NOW - 400 * DAY, emails: ['z@datlas.io'] }),            // idle → decays
  ];
  const fresh: DiscoveredContext[] = [
    disc('Nomik', 9, ['a@example.com', 'b@example.com']),         // same label, bigger → GROWS
    disc('Acme Corp', 4, ['x@acme.co', 'y@acme.co']),       // same people, new label → SUPERSEDES
    disc('Kima', 3, ['alexis@kima.com']),                   // brand new → BORN
    // Datlas: no fresh evidence + idle 400d → DECAYS
  ];
  const deltas = computeContextDeltas(existing, fresh, NOW);
  const byType = (t: string) => deltas.filter((d) => d.type === t);
  ok(byType('born').length === 1 && byType('born')[0].label === 'Kima', 'a never-seen cluster is BORN');
  ok(byType('grows').length === 1 && byType('grows')[0].contextId === 'c-nomik', 'a context with more members GROWS');
  ok(byType('supersedes').length === 1 && byType('supersedes')[0].newLabel === 'Acme Corp', 'same people + new label → SUPERSEDES (kept in history)');
  ok(byType('decays').length === 1 && byType('decays')[0].contextId === 'c-datlas', 'an idle context DECAYS to dormant');

  // Production decay must fire from the row's own updated_at when no discovery.lastSeen was stamped
  // (nothing stamps it in prod) — else decay would be dead. An unmatched context with a year-old
  // updated_at + empty discovery decays; a freshly-updated one does not.
  const noStamp: ContextRow[] = [
    { ...ctx('c-stale', 'Stale', 'active', {}), updatedAt: new Date(NOW - 400 * DAY).toISOString() },
    { ...ctx('c-fresh', 'Fresh', 'active', {}), updatedAt: new Date(NOW - 10 * DAY).toISOString() },
  ];
  const noStampDeltas = computeContextDeltas(noStamp, [], NOW);
  ok(noStampDeltas.length === 1 && noStampDeltas[0].type === 'decays' && noStampDeltas[0].contextId === 'c-stale', 'decay fires from updated_at when no lastSeen is stamped (the production path)');

  // ── applyDeltas persists each through the store ──
  const calls: string[] = [];
  const store: ContextStorePort = {
    createContext: async (i: CreateContextInput) => { calls.push(`create:${i.label}:${i.status}`); return ctx('new', i.label, 'proposed', {}); },
    updateContext: async (id: string, p: UpdateContextPatch) => { calls.push(`update:${id}:${p.label ?? 'conf'}`); return ctx(id, p.label ?? 'x', 'active', {}); },
    closeContext: async (id: string, to: 'dormant' | 'archived') => { calls.push(`close:${id}:${to}`); return ctx(id, 'x', to, {}); },
  };
  const applied = await applyDeltas(deltas, store, { ownerPrincipalId: 'owner' });
  ok(applied.length === 4, 'all four deltas applied');
  ok(calls.includes('create:Kima:proposed'), 'born → createContext (proposed, never auto-confirmed)');
  ok(calls.includes('close:c-datlas:dormant'), 'decays → closeContext(dormant) — recoverable, not deleted');
  ok(calls.includes('update:c-acme:Acme Corp'), 'supersedes → updateContext relabels (old kept in history bi-temporally)');
  ok(calls.some((c) => c.startsWith('update:c-nomik')), 'grows → updateContext sharpens the context');
}

// ── The connect-more flywheel — ≥1 connect acted on ─────────────────────────
console.log('\n# connect-more flywheel — connecting a tool enriches its context');
{
  const nomik = ctx('c-nomik', 'Nomik', 'active', { size: 5 });
  const delta = connectEnrichmentDelta(nomik, 'stripe');
  ok(delta.type === 'grows' && delta.contextId === 'c-nomik' && delta.detail.includes('stripe'), 'connecting Stripe → a grows delta on Nomik (deeper re-run queued)');

  const calls: string[] = [];
  const store: ContextStorePort = {
    createContext: async () => ctx('x', 'x', 'proposed', {}),
    updateContext: async (id: string) => { calls.push(`update:${id}`); return ctx(id, 'Nomik', 'active', {}); },
    closeContext: async (id: string, to: 'dormant' | 'archived') => ctx(id, 'x', to, {}),
  };
  const applied = await applyDeltas([delta], store);
  ok(applied.length === 1 && calls.length === 1 && calls[0] === 'update:c-nomik', '≥1 connect acted on → the context is enriched (persisted)');
}

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
})();
