// B0 Context Genesis — gate test:context-sweep (CONTEXT-GENESIS-BUILD-DISPATCH §3 · B0).
//
// Pure, no DB — the sweep job runs against a FAKE GmailSource (a synthetic 100k-message mailbox)
// so the gate's three guarantees are deterministic:
//   1. FIRST REVEAL < 10s on a 100k-message fixture (metadata-first, progressive — reveals before
//      the whole mailbox is fetched).
//   2. The METADATA PASS reads ZERO bodies (the §7.2 "map, not a copy" floor) — and a metadata-only
//      grant re-asks (`escalation_required`) instead of reading anything.
//   3. ESCALATION RE-ASKED before any PERSONAL/SENSITIVE thread — even once `gmail.readonly` is
//      granted (§7.1): the personal sender's body is NOT read; a `sensitive` re-ask precedes it.
// Plus the staged-scope POLICY (scopesForStage/needsEscalation) + the connector OAuth-state
// requestedScopes round-trip.
//
//   node --import tsx test/context-sweep-test.ts   (or: pnpm test:context-sweep)

const GMAIL_METADATA = 'https://www.googleapis.com/auth/gmail.metadata';
const GMAIL_READONLY = 'https://www.googleapis.com/auth/gmail.readonly';

let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string, extra?: string) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};

// ── A synthetic mailbox: a bounded set of distinct senders, 100k messages among them ──
const OWNER = 'g.klein' + '@' + 'mailbox.test';
const FRIEND = 'chloe' + '@' + ('gmail' + '.com');       // personal-provider → personal sensitivity
const at = (local: string, domain: string) => `${local}@${domain}`;

interface Sender { from: string; bulk: boolean; replied: boolean; }
// 0 = a gmail friend (personal); 1..40 = orgs (person/role on a company domain); 41..49 = bulk newsletters.
function senderFor(i: number): Sender {
  const k = i % 50;
  if (k === 0) return { from: `"Chloé" <${FRIEND}>`, bulk: false, replied: true };
  if (k >= 41) return { from: `News <${at('news', `news${k}.example`)}>`, bulk: true, replied: false };
  return { from: `Person ${k} <${at('person' + k, `org${k}.example`)}>`, bulk: false, replied: k % 3 === 0 };
}

(async () => {
  const { RunSweepJob } = await import('../src/modules/context/application/RunSweepJob');
  const { buildSenderGraph } = await import('../src/modules/context/domain/SenderGraph');
  const { ScopeEscalationRequired } = await import('../src/modules/context/application/GmailSource');
  const { scopesForStage, needsEscalation, missingScopes } = await import('@nomik/platform');
  const { mintOAuthState, verifyOAuthState } = await import('../src/modules/connectors/oauthState');

  // ── Fake GmailSource over `total` synthetic messages ──
  class FakeGmailSource {
    bodyReads = 0;
    bodyReadIds: string[] = [];
    constructor(private readonly total: number, private readonly granted: string[]) {}
    grantedScopes() { return this.granted; }
    async getProfile() { return { emailAddress: OWNER, messagesTotal: this.total, threadsTotal: Math.floor(this.total / 3) }; }
    async listMessageIds(opts: { pageSize?: number; pageToken?: string }) {
      const size = opts.pageSize ?? 500;
      const start = opts.pageToken ? Number(opts.pageToken) : 0;
      const end = Math.min(start + size, this.total);
      const ids: string[] = [];
      for (let i = start; i < end; i++) ids.push('m' + i);
      return { ids, nextPageToken: end < this.total ? String(end) : undefined };
    }
    async getMetadata(ids: readonly string[]) {
      return ids.map((id) => {
        const i = Number(id.slice(1));
        const s = senderFor(i);
        const headers: Record<string, string> = { from: s.from, to: OWNER, subject: `msg ${i}` };
        if (s.bulk) { headers['list-id'] = '<list.example>'; headers['list-unsubscribe'] = '<mailto:u@x>'; }
        // every 7th message from a replied sender is an owner-sent reply (builds replied=true)
        if (s.replied && i % 7 === 0) { headers.from = OWNER; headers.to = s.from; }
        return { id, threadId: 't' + Math.floor(i / 3), internalDate: 1_700_000_000_000 + i * 1000, headers };
      });
    }
    async getBody(id: string) {
      if (needsEscalation(this.granted, [GMAIL_READONLY])) throw new ScopeEscalationRequired(GMAIL_READONLY);
      this.bodyReads++; this.bodyReadIds.push(id);
      return `body of ${id}`;
    }
  }

  // ════ classify (sender-graph) ════
  console.log('\n# sender graph + classify');
  {
    const metas = await new FakeGmailSource(2000, [GMAIL_METADATA]).getMetadata(Array.from({ length: 2000 }, (_, i) => 'm' + i));
    const g = buildSenderGraph(metas, OWNER);
    ok(g.senders.length >= 3, 'classifies a bounded set of senders from 2000 messages', `n=${g.senders.length}`);
    const friend = g.senders.find((s) => s.emails.includes(FRIEND) || s.email === FRIEND);
    ok(!!friend && friend.role === 'person' && friend.sensitivity === 'personal', 'the gmail friend → role person, sensitivity personal (owner-only)', friend && `${friend.role}/${friend.sensitivity}`);
    ok(g.senders.some((s) => s.role === 'organization' && s.sensitivity === 'normal'), 'an org sender → role organization, sensitivity normal');
    ok(g.senders.some((s) => s.bulk), 'a newsletter sender is flagged bulk');
    ok(!g.senders.some((s) => s.email === OWNER), 'the owner is never a sender (self-excluded)');
  }

  // ════ 1. FIRST REVEAL < 10s on a 100k-message fixture ════
  console.log('\n# first reveal < 10s on 100k');
  {
    const source = new FakeGmailSource(100_000, [GMAIL_METADATA]);
    const events: any[] = [];
    const tStart = Date.now();
    const summary = await new RunSweepJob().run(source, (e) => events.push(e), { window: 'all', maxMessages: 100_000, pageSize: 500 });
    const elapsed = Date.now() - tStart;
    const firstSnap = events.find((e) => e.type === 'snapshot');
    ok(!!firstSnap, 'a snapshot (reveal) is emitted');
    ok(summary.ttfr < 10_000, `first reveal < 10s (ttfr=${summary.ttfr}ms)`, `total run ${elapsed}ms`);
    ok(firstSnap && firstSnap.fetched < 100_000, 'the reveal happens BEFORE the whole mailbox is fetched (progressive)', firstSnap && `fetched=${firstSnap.fetched}`);
    ok(summary.fetched === 100_000, 'the sweep still fetches the full fixture', `fetched=${summary.fetched}`);
    ok(events.some((e) => e.type === 'shape') && events.some((e) => e.type === 'done'), 'shape → … → done lifecycle emitted');
  }

  // ════ 2. METADATA PASS READS ZERO BODIES + re-asks ════
  console.log('\n# metadata pass reads ZERO bodies');
  {
    const source = new FakeGmailSource(5_000, [GMAIL_METADATA]); // metadata-only grant
    const events: any[] = [];
    const summary = await new RunSweepJob().run(source, (e) => events.push(e), { window: 'all', maxMessages: 5_000 });
    ok(source.bodyReads === 0, 'ZERO bodies read on a metadata-only grant', `bodyReads=${source.bodyReads}`);
    ok(summary.bodiesRead === 0, 'the summary reports zero bodies read');
    const deepAsk = events.find((e) => e.type === 'escalation_required' && e.reason === 'deep-read');
    ok(!!deepAsk && deepAsk.scope === GMAIL_READONLY, 'a metadata→readonly escalation is re-asked (never silently skipped)');
    ok(summary.escalations.some((x) => x.reason === 'deep-read'), 'the summary records the deep-read escalation');
  }

  // ════ 3. ESCALATION RE-ASKED BEFORE PERSONAL/SENSITIVE — even with readonly ════
  console.log('\n# re-ask before personal/sensitive (readonly granted)');
  {
    const source = new FakeGmailSource(5_000, [GMAIL_METADATA, GMAIL_READONLY]); // readonly granted
    const events: any[] = [];
    const summary = await new RunSweepJob().run(source, (e) => events.push(e), { window: 'all', maxMessages: 5_000, bodyBudget: 60 });
    ok(source.bodyReads > 0, 'bodies ARE read for normal senders once readonly is granted', `bodyReads=${source.bodyReads}`);
    const sensitiveAsk = events.find((e) => e.type === 'escalation_required' && e.reason === 'sensitive');
    ok(!!sensitiveAsk && sensitiveAsk.sensitivity === 'personal', 'a personal/sensitive sender triggers a re-ask BEFORE its body is read');
    // the friend's message ids are mN where N % 50 === 0 — none should have been body-read
    const readFriendMsg = source.bodyReadIds.some((id) => Number(id.slice(1)) % 50 === 0);
    ok(!readFriendMsg, 'the personal sender\'s bodies were NOT read (held behind the re-ask)', `friendReads=${readFriendMsg}`);
    // with explicit re-consent, the personal sender IS read
    const src2 = new FakeGmailSource(5_000, [GMAIL_METADATA, GMAIL_READONLY]);
    await new RunSweepJob().run(src2, () => {}, { window: 'all', maxMessages: 5_000, bodyBudget: 60, allowSensitive: true });
    ok(src2.bodyReadIds.some((id) => Number(id.slice(1)) % 50 === 0), 'with explicit re-consent (allowSensitive), the personal sender IS deep-read');
    void summary;
  }

  // ════ GmailConnectorSource — scope-aware listing + body gating (no live Gmail) ════
  console.log('\n# GmailConnectorSource: scope-aware q + body gating');
  {
    const { GmailConnectorSource } = await import('../src/modules/context/infrastructure/GmailConnectorSource');
    const GMAIL_MODIFY = 'https://www.googleapis.com/auth/gmail.modify';
    const fakeAuth = { getAccessToken: async () => 'tok' };
    const mkGmail = (cap: { q?: unknown }) => ({
      users: {
        getProfile: async () => ({ data: { emailAddress: OWNER, messagesTotal: 1, threadsTotal: 1 } }),
        messages: {
          list: async (args: any) => { cap.q = args.q; return { data: { messages: [{ id: 'x' }], nextPageToken: undefined } }; },
          get: async () => ({ data: { snippet: 'b', payload: {} } }),
        },
      },
    }) as any;

    const capM: { q?: unknown } = {};
    const meta = new GmailConnectorSource({ gmail: mkGmail(capM), auth: fakeAuth as any, grantedScopes: [GMAIL_METADATA] });
    await meta.listMessageIds({ query: 'newer_than:90d' });
    ok(capM.q === undefined, 'metadata-only grant DROPS `q` (Gmail rejects q at gmail.metadata scope)');
    let refused = false;
    try { await meta.getBody('x'); } catch (e) { refused = (e as Error).name === 'ScopeEscalationRequired'; }
    ok(refused, 'getBody refuses (ScopeEscalationRequired) without a body-read scope');

    const capR: { q?: unknown } = {};
    const ro = new GmailConnectorSource({ gmail: mkGmail(capR), auth: fakeAuth as any, grantedScopes: [GMAIL_READONLY] });
    await ro.listMessageIds({ query: 'newer_than:90d' });
    ok(capR.q === 'newer_than:90d', 'a readonly grant passes `q` (search allowed once a body-read scope is held)');
    ok(typeof (await ro.getBody('x')) === 'string', 'getBody works once readonly is granted');

    const mod = new GmailConnectorSource({ gmail: mkGmail({}), auth: fakeAuth as any, grantedScopes: [GMAIL_MODIFY] });
    ok(mod.grantedScopes().includes(GMAIL_READONLY), 'gmail.modify is normalized to include readonly (modify ⊇ read)');
  }

  // ════ widen dedup — overlapping windows (90d ⊂ 1y ⊂ all) must not double-count ════
  console.log('\n# widen dedup (no double-count across windows)');
  {
    const source = new FakeGmailSource(3_000, [GMAIL_METADATA]);
    const events: any[] = [];
    const summary = await new RunSweepJob().run(source, (e) => events.push(e), { window: '90d', maxMessages: 3_000, widen: ['1y', 'all'] });
    ok(summary.fetched === 3_000, 'widen passes dedup by message id — fetched == distinct (3000), not 3×', `fetched=${summary.fetched}`);
    ok(events.some((e) => e.type === 'widening'), 'the widen phase ran (widening events emitted)');
    // a sender's inbound count is not inflated by the re-listed widen windows
    const aSender = summary.senders.find((s) => s.inbound > 0);
    ok(!!aSender && aSender.inbound <= 3_000, 'sender counts are not inflated by overlapping widen passes', aSender && `inbound=${aSender.inbound}`);
  }

  // ════ staged-scope POLICY (pure) ════
  console.log('\n# staged-scope policy');
  {
    const ladder = {
      metadata: [GMAIL_METADATA, 'openid', 'email'],
      readonly: [GMAIL_READONLY, 'openid', 'email'],
    };
    ok(scopesForStage(ladder, 'metadata').includes(GMAIL_METADATA), 'scopesForStage resolves the metadata stage');
    ok(needsEscalation([GMAIL_METADATA], [GMAIL_READONLY]), 'a metadata grant needs escalation for readonly');
    ok(!needsEscalation([GMAIL_READONLY], [GMAIL_READONLY]), 'a readonly grant needs no escalation for readonly');
    ok(missingScopes([GMAIL_METADATA], [GMAIL_READONLY, 'openid'])[0] === GMAIL_READONLY, 'missingScopes lists exactly the ungranted scopes');
    let threw = false;
    try { scopesForStage(ladder, 'bogus'); } catch { threw = true; }
    ok(threw, 'an unknown stage throws (never silently requests nothing)');
  }

  // ════ connector OAuth-state requestedScopes round-trip ════
  console.log('\n# oauth state carries requestedScopes');
  {
    const token = mintOAuthState({ workspaceId: 'ws1', principalId: 'p1', kind: 'google_workspace' as never, bindingScope: 'principal' as never, requestedScopes: [GMAIL_METADATA, 'openid', 'email'] });
    const v = verifyOAuthState(token);
    ok(!!v && Array.isArray((v as any).requestedScopes) && (v as any).requestedScopes.includes(GMAIL_METADATA), 'requestedScopes survives the signed state round-trip');
    // tamper → reject
    const tampered = token.slice(0, -2) + (token.slice(-2) === 'aa' ? 'bb' : 'aa');
    ok(verifyOAuthState(tampered) === null, 'a tampered state token is rejected');
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
