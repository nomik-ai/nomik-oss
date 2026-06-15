// 🟣 PROVIDER-CLOUD — Vapi public-API simulator (api.vapi.ai).
//
// REST routing strategy. The REAL @vapi-ai/server-sdk (VapiClient, Bearer auth,
// global-fetch transport → caught by the undici MockAgent) builds the request and
// PARSES the reply, so a wrong-shaped reply makes the SDK throw (self-verifying).
//
// Wire surface the Fern SDK produces (base https://api.vapi.ai):
//   • client.calls.list(req)        → GET  /call?{assistantId,phoneNumberId,limit,createdAt*,updatedAt*}  → Call[]  (PLAIN ARRAY)
//   • client.calls.get({id})        → GET  /call/{id}                                                      → Call
//   • client.calls.create(dto)      → POST /call   (json body)                                             → Call    (single-customer)
//   • client.assistants.list(req)   → GET  /assistant?{limit}                                              → Assistant[] (PLAIN ARRAY)
//   • client.assistants.get({id})   → GET  /assistant/{id}                                                 → Assistant
//   • client.assistants.create(dto) → POST /assistant (json body)                                          → Assistant
// Auth on the wire: `Authorization: Bearer <apiKey>`. Errors mirror Vapi's
// `{ message, error, statusCode }` envelope; 404 on unmodelled routes (never empty-OK).
//
// Data is the SAME shape + universe as the action-mock (mock/providers/vapi.ts):
// ~23 seeded calls (4 generic scenarios + 3 universe-coherent collections/onboarding/
// renewal calls about Northwind's real customers + INV numbers) and 3 assistants.
// create_call lands a status=queued Call in the log a follow-up list/get sees.
// Deterministic (no Date.now()/Math.random()).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { isoDaysAgo, detInt, uuidLike, INVOICES, customerByKey, OUR_COMPANY } from '../../mock/providers/_seed';

// ── Types (mirror the real Vapi Call / Assistant objects) ─────────────────────

type CallType = 'inboundPhoneCall' | 'outboundPhoneCall' | 'webCall' | 'vapi.websocketCall';
type CallStatus = 'scheduled' | 'queued' | 'ringing' | 'in-progress' | 'forwarding' | 'ended';
type MessageRole = 'user' | 'assistant' | 'system' | 'bot' | 'tool';
interface CostBreakdown { transport: number; stt: number; llm: number; tts: number; vapi: number; total: number }
interface CallMessage { role: MessageRole; message: string; time: number; secondsFromStart: number }
interface Call {
  id: string; orgId: string; type: CallType; status: CallStatus;
  endedReason: string | null; assistantId: string; phoneNumberId: string;
  customer: { number: string };
  createdAt: string; updatedAt: string; startedAt: string | null; endedAt: string | null;
  cost: number; costBreakdown: CostBreakdown;
  artifact: { transcript: string; recordingUrl: string | null; messages: CallMessage[] };
  analysis: { summary: string; structuredData: Record<string, unknown>; successEvaluation: string };
  messages: CallMessage[];
}
interface Assistant {
  id: string; orgId: string; name: string; createdAt: string; updatedAt: string;
  model: { provider: string; model: string };
  voice: { provider: string; voiceId: string };
  firstMessage: string;
  transcriber: { provider: string; model: string };
}
interface VapiWorld { calls: Call[]; assistants: Assistant[] }

// A single stable orgId for the mock universe (Vapi scopes every object to an org).
const ORG_ID = uuidLike(900);
// Fixed "now" for create_* writes (determinism — matches _seed's as-of instant).
const SEED_NOW = '2026-06-01T12:00:00.000Z';

/** Unix epoch MILLISECONDS for an ISO-8601 instant (Vapi messages[].time is epoch-ms). */
function epochMs(iso: string): number {
  return Date.parse(iso);
}

const SCENARIOS: Array<{ type: CallType; reason: string; cost: number; transcript: string; summary: string; success: string; number: string; structured: Record<string, unknown> }> = [
  { type: 'outboundPhoneCall', reason: 'customer-ended-call', cost: 0.42, transcript: 'AI: Hi, this is Riley from Bright Dental confirming your 3pm Thursday cleaning. Can you make it?\nUser: Yes that works.\nAI: Great, see you then!', summary: 'Customer confirmed Thursday 3pm appointment.', success: 'true', number: '+14155551234', structured: { appointmentConfirmed: true, appointmentTime: 'Thursday 3pm' } },
  { type: 'inboundPhoneCall', reason: 'assistant-ended-call', cost: 0.31, transcript: 'User: Hi, I have a question about my last invoice.\nAI: Of course — I can see invoice INV-2041. There was a double charge; I have escalated it to our billing team.\nUser: Thank you.', summary: 'Caller asked about billing discrepancy on invoice INV-2041; escalated to human.', success: 'true', number: '+14155550199', structured: { intent: 'billing_dispute', invoice: 'INV-2041', escalated: true } },
  { type: 'outboundPhoneCall', reason: 'customer-did-not-answer', cost: 0.03, transcript: '', summary: 'No answer — voicemail not reached.', success: 'false', number: '+13105550456', structured: { reached: false } },
  { type: 'webCall', reason: 'silence-timed-out', cost: 0.12, transcript: 'AI: Hello, how can I help you today?\n[silence]', summary: 'Web caller went silent; session timed out.', success: 'false', number: 'web-session', structured: { reached: false, reason: 'silence' } },
];

/** Parse one transcript into the Vapi artifact.messages[] shape (role/message/time/secondsFromStart). */
function toMessages(transcript: string, startedAtMs: number): CallMessage[] {
  if (!transcript) return [];
  return transcript.split('\n').filter((l) => l.includes(':')).map((line, k): CallMessage => {
    const role: MessageRole = line.startsWith('User') ? 'user' : line.startsWith('AI') ? 'bot' : 'system';
    const secondsFromStart = k * 6;
    return { role, message: line.slice(line.indexOf(':') + 1).trim(), time: startedAtMs + secondsFromStart * 1000, secondsFromStart };
  });
}

/** Build the mutable Vapi world from the shared business universe. Deterministic. */
export function initVapiWorld(): VapiWorld {
  const assistantSeed: Array<Omit<Assistant, 'id' | 'orgId' | 'createdAt' | 'updatedAt'>> = [
    { name: 'Bright Dental Receptionist', model: { provider: 'openai', model: 'gpt-4o' }, voice: { provider: 'cartesia', voiceId: 'sonic-2' }, firstMessage: 'Hi, this is Riley from Bright Dental — how can I help?', transcriber: { provider: 'deepgram', model: 'nova-3' } },
    { name: 'Sales Qualifier', model: { provider: 'anthropic', model: 'claude-sonnet-4-6' }, voice: { provider: 'cartesia', voiceId: 'sonic-2' }, firstMessage: 'Hi, thanks for your interest — mind if I ask a few quick questions?', transcriber: { provider: 'deepgram', model: 'nova-2-phonecall' } },
    { name: 'Support Triage', model: { provider: 'openai', model: 'gpt-4o-mini' }, voice: { provider: 'cartesia', voiceId: 'sonic-2' }, firstMessage: 'Support line, how can I help you today?', transcriber: { provider: 'deepgram', model: 'nova-3' } },
  ];
  const assistants: Assistant[] = assistantSeed.map((a, i) => ({
    id: uuidLike(901 + i), orgId: ORG_ID, createdAt: isoDaysAgo(90 - i), updatedAt: isoDaysAgo(7 - i > 0 ? 7 - i : 1), ...a,
  }));

  const calls: Call[] = [];
  for (let i = 0; i < 20; i++) {
    const s = SCENARIOS[i % SCENARIOS.length];
    const assistant = assistants[i % assistants.length];
    const durationSec = s.reason === 'customer-did-not-answer' ? 0 : detInt(i, 45, 360);
    const createdAt = isoDaysAgo(i + 1);
    const startedAt = durationSec > 0 ? isoDaysAgo(i + 1, 1 / 3600) : null; // ~1s after create (ring)
    const endedAt = isoDaysAgo(i + 1, durationSec / 3600);
    const total = Number((s.cost * (1 + (i % 3) * 0.05)).toFixed(2));
    const transportShare = Number((total * 0.05).toFixed(3));
    const sttShare = Number((total * 0.19).toFixed(3));
    const llmShare = Number((total * 0.43).toFixed(3));
    const ttsShare = Number((total * 0.24).toFixed(3));
    const vapiShare = Number((total - transportShare - sttShare - llmShare - ttsShare).toFixed(3));
    const startedAtMs = epochMs(startedAt ?? createdAt);
    const messages = toMessages(s.transcript, startedAtMs);
    calls.push({
      id: uuidLike(i + 1), orgId: ORG_ID, type: s.type, status: 'ended', endedReason: s.reason,
      assistantId: assistant.id, phoneNumberId: uuidLike(i + 700), customer: { number: s.number },
      createdAt, updatedAt: endedAt, startedAt, endedAt, cost: total,
      costBreakdown: { transport: transportShare, stt: sttShare, llm: llmShare, tts: ttsShare, vapi: vapiShare, total },
      artifact: { transcript: s.transcript, recordingUrl: durationSec > 0 ? `https://storage.vapi.ai/${uuidLike(i + 400)}.wav` : null, messages },
      analysis: { summary: s.summary, structuredData: s.structured, successEvaluation: s.success },
      messages,
    });
  }

  // ── Universe-coherent calls — about Northwind's REAL customers + invoices. ──
  const acme = customerByKey('acme');
  const nimbus = customerByKey('nimbus');
  const brightfin = customerByKey('brightfin');
  const invAcme = INVOICES.find((v) => v.number === 'INV-2006')!; // acme, overdue
  const invNimbus = INVOICES.find((v) => v.number === 'INV-2004')!; // nimbus, open
  const invBright = INVOICES.find((v) => v.number === 'INV-2002')!; // brightfin, paid
  const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const usdShort = (cents: number) => `$${(cents / 100).toLocaleString('en-US')}`;

  const universeScenarios: Array<{
    type: CallType; reason: string; cost: number; assistant: Assistant; number: string;
    daysAgo: number; durationSec: number; transcript: string; summary: string; success: string;
    structured: Record<string, unknown>;
  }> = [
    {
      type: 'outboundPhoneCall', reason: 'customer-ended-call', cost: 0.58,
      assistant: assistants[2], number: '+15125550106', daysAgo: 2, durationSec: 142,
      transcript: `AI: Hi, this is the accounts team at ${OUR_COMPANY.name}. Am I speaking with ${acme.contactName} at ${acme.name}?\nUser: Speaking, yes.\nAI: Great. I'm calling about invoice ${invAcme.number} for ${usdShort(invAcme.amountCents)}, which is now 30 days past due. Can we get that settled this week?\nUser: Sorry about that — we had a vendor mix-up. I can pay it by Friday.\nAI: Perfect, I'll note ${invAcme.number} as promised-to-pay by Friday and email a copy of the invoice to ${acme.contactEmail}.\nUser: Thanks, appreciate it.`,
      summary: `Outbound collections to ${acme.name} on overdue invoice ${invAcme.number} (${usd(invAcme.amountCents)}, 30 days past due). ${acme.contactName} committed to pay by Friday; invoice copy to be re-sent to ${acme.contactEmail}.`,
      success: 'true',
      structured: { invoice: invAcme.number, customer: acme.name, amountCents: invAcme.amountCents, outcome: 'promise_to_pay', promisedBy: 'Friday' },
    },
    {
      type: 'inboundPhoneCall', reason: 'assistant-ended-call', cost: 0.37,
      assistant: assistants[2], number: '+12065550104', daysAgo: 4, durationSec: 188,
      transcript: `User: Hi, this is ${nimbus.contactName} from ${nimbus.name}. We just got invoice ${invNimbus.number} and I have an onboarding question.\nAI: Of course — I can see invoice ${invNimbus.number} for ${usdShort(invNimbus.amountCents)}, that covers your Onboarding & Setup. What can I help with?\nUser: When does our setup window start once we pay?\nAI: Setup kicks off within two business days of payment, and your onboarding specialist will reach out at ${nimbus.contactEmail}. The invoice is due in five days.\nUser: Got it, that's clear — thank you.`,
      summary: `Inbound onboarding question from ${nimbus.contactName} at ${nimbus.name} regarding open invoice ${invNimbus.number} (${usd(invNimbus.amountCents)}, Onboarding & Setup). Explained setup begins within two business days of payment; follow-up to ${nimbus.contactEmail}.`,
      success: 'true',
      structured: { invoice: invNimbus.number, customer: nimbus.name, intent: 'onboarding_question', resolved: true },
    },
    {
      type: 'outboundPhoneCall', reason: 'customer-ended-call', cost: 0.49,
      assistant: assistants[1], number: '+12125550102', daysAgo: 6, durationSec: 121,
      transcript: `AI: Hi ${brightfin.contactName}, this is ${OUR_COMPANY.name} calling to confirm your renewal for ${brightfin.name}.\nUser: Yes, we'd like to renew.\nAI: Wonderful — your last invoice ${invBright.number} for ${usdShort(invBright.amountCents)} is paid in full, so I'll roll your Design Retainer into the next term and send the renewal to ${brightfin.contactEmail}.\nUser: Perfect, please do.\nAI: Done — you're all set for another year.`,
      summary: `Outbound renewal confirmation with ${brightfin.contactName} at ${brightfin.name}. Prior invoice ${invBright.number} (${usd(invBright.amountCents)}) confirmed paid; Design Retainer renewed and renewal docs to be sent to ${brightfin.contactEmail}.`,
      success: 'true',
      structured: { invoice: invBright.number, customer: brightfin.name, intent: 'renewal', renewed: true },
    },
  ];

  universeScenarios.forEach((s, j) => {
    const seedIdx = 1000 + j;
    const createdAt = isoDaysAgo(s.daysAgo);
    const startedAt = isoDaysAgo(s.daysAgo, 1 / 3600);
    const endedAt = isoDaysAgo(s.daysAgo, s.durationSec / 3600);
    const total = s.cost;
    const transportShare = Number((total * 0.05).toFixed(3));
    const sttShare = Number((total * 0.19).toFixed(3));
    const llmShare = Number((total * 0.43).toFixed(3));
    const ttsShare = Number((total * 0.24).toFixed(3));
    const vapiShare = Number((total - transportShare - sttShare - llmShare - ttsShare).toFixed(3));
    const messages = toMessages(s.transcript, epochMs(startedAt));
    calls.push({
      id: uuidLike(seedIdx), orgId: ORG_ID, type: s.type, status: 'ended', endedReason: s.reason,
      assistantId: s.assistant.id, phoneNumberId: uuidLike(seedIdx + 50), customer: { number: s.number },
      createdAt, updatedAt: endedAt, startedAt, endedAt, cost: total,
      costBreakdown: { transport: transportShare, stt: sttShare, llm: llmShare, tts: ttsShare, vapi: vapiShare, total },
      artifact: { transcript: s.transcript, recordingUrl: `https://storage.vapi.ai/${uuidLike(seedIdx + 100)}.wav`, messages },
      analysis: { summary: s.summary, structuredData: s.structured, successEvaluation: s.success },
      messages,
    });
  });

  return { calls, assistants };
}

// ── Error helpers — mirror Vapi's `{ message, error, statusCode }` envelope. ──

function vapiError(statusCode: number, error: string, message: string): SimResponse {
  return json(statusCode, { message, error, statusCode });
}
function authError(): SimResponse {
  return vapiError(401, 'Unauthorized', 'Invalid Key');
}
function notFound(message: string): SimResponse {
  return vapiError(404, 'Not Found', message);
}

// ── List filters (the SDK forwards these as query params on GET /call). ──

function filterCalls(calls: Call[], q: URLSearchParams): Call[] {
  let out = calls;
  const assistantId = q.get('assistantId');
  const phoneNumberId = q.get('phoneNumberId');
  if (assistantId) out = out.filter((c) => c.assistantId === assistantId);
  if (phoneNumberId) out = out.filter((c) => c.phoneNumberId === phoneNumberId);
  const cmp: Array<[string, (c: Call, v: string) => boolean]> = [
    ['createdAtGt', (c, v) => c.createdAt > v], ['createdAtLt', (c, v) => c.createdAt < v],
    ['createdAtGe', (c, v) => c.createdAt >= v], ['createdAtLe', (c, v) => c.createdAt <= v],
    ['updatedAtGt', (c, v) => c.updatedAt > v], ['updatedAtLt', (c, v) => c.updatedAt < v],
    ['updatedAtGe', (c, v) => c.updatedAt >= v], ['updatedAtLe', (c, v) => c.updatedAt <= v],
  ];
  for (const [key, pred] of cmp) {
    const v = q.get(key);
    if (v) out = out.filter((c) => pred(c, v));
  }
  out = [...out].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const limit = Number(q.get('limit') ?? '100');
  return out.slice(0, Number.isFinite(limit) && limit > 0 ? limit : 100);
}

export function vapiSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'vapi', initVapiWorld);
  const { method, path, query } = req;

  // ── Calls ──────────────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/call') {
    // Vapi List Calls returns a PLAIN ARRAY (not an envelope).
    return json(200, filterCalls(w.calls, query));
  }
  const callId = path.match(/^\/call\/([^/]+)$/);
  if (method === 'GET' && callId) {
    const c = w.calls.find((x) => x.id === decodeURIComponent(callId[1]));
    return c ? json(200, c) : notFound(`Call not found: ${decodeURIComponent(callId[1])}`);
  }
  if (method === 'POST' && path === '/call') {
    const b = parseBody(req) as { assistantId?: string; phoneNumberId?: string; customer?: { number?: string } };
    if (!b.assistantId || !w.assistants.find((a) => a.id === b.assistantId)) {
      return vapiError(400, 'Bad Request', `assistantId ${b.assistantId ?? '(missing)'} not found`);
    }
    const idx = w.calls.length + 1;
    const call: Call = {
      id: uuidLike(2000 + idx), orgId: ORG_ID, type: 'outboundPhoneCall', status: 'queued', endedReason: null,
      assistantId: b.assistantId, phoneNumberId: b.phoneNumberId ?? uuidLike(2500 + idx),
      customer: { number: b.customer?.number ?? '' },
      createdAt: SEED_NOW, updatedAt: SEED_NOW, startedAt: null, endedAt: null, cost: 0,
      costBreakdown: { transport: 0, stt: 0, llm: 0, tts: 0, vapi: 0, total: 0 },
      artifact: { transcript: '', recordingUrl: null, messages: [] },
      analysis: { summary: '', structuredData: {}, successEvaluation: 'pending' }, messages: [],
    };
    // WRITE: the queued call lands in the log a subsequent list/get sees.
    w.calls.push(call);
    // Real Vapi returns the full created Call object (201, single-customer create).
    return json(201, call);
  }

  // ── Assistants ───────────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/assistant') {
    const limit = Number(query.get('limit') ?? '100');
    const list = [...w.assistants].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    // Plain array, like the real List Assistants endpoint.
    return json(200, list.slice(0, Number.isFinite(limit) && limit > 0 ? limit : 100));
  }
  const asstId = path.match(/^\/assistant\/([^/]+)$/);
  if (method === 'GET' && asstId) {
    const a = w.assistants.find((x) => x.id === decodeURIComponent(asstId[1]));
    return a ? json(200, a) : notFound(`Assistant not found: ${decodeURIComponent(asstId[1])}`);
  }
  if (method === 'POST' && path === '/assistant') {
    const b = parseBody(req) as { name?: string; model?: { provider: string; model: string }; voice?: { provider: string; voiceId: string }; firstMessage?: string; transcriber?: { provider: string; model: string } };
    const idx = w.assistants.length + 1;
    const assistant: Assistant = {
      id: uuidLike(3000 + idx), orgId: ORG_ID, name: b.name ?? `Assistant ${idx}`,
      createdAt: SEED_NOW, updatedAt: SEED_NOW,
      model: b.model ?? { provider: 'openai', model: 'gpt-4o' },
      voice: b.voice ?? { provider: 'cartesia', voiceId: 'sonic-2' },
      firstMessage: b.firstMessage ?? 'Hello, how can I help you today?',
      transcriber: b.transcriber ?? { provider: 'deepgram', model: 'nova-3' },
    };
    // WRITE: a subsequent list/get sees the new assistant.
    w.assistants.push(assistant);
    return json(201, assistant);
  }

  return notFound(`Cannot ${method} ${path}`);
}
