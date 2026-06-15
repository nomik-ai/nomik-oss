// WS-CONNECTORS-MARKETPLACE — card blocks (summary / list / metric / diff / connect).
//
// Cards are sugar over section+content compositions, but they ship as first-class
// blocks because their shape is what connectors emit most often (PR card, invoice
// card, contact card, etc.). The connect card (card.connect) is load-bearing for
// the chat-driven connect flow — emitted by oracle.suggest_connector and by 412
// fleet-dormant responses.

import { clsx } from 'clsx';
import { Fragment, useState } from 'react';
import { safeHref } from '../safeHref';
import { ButtonBlockView } from './interactive';
import type {
  CardSummaryBlock,
  CardStatusBlock,
  CardStatusRow,
  CardListBlock,
  CardMetricBlock,
  CardDiffBlock,
  CardNoticeBlock,
  CardReceiptBlock,
  CardConnectBlock,
  CardApprovalBlock,
  CardPreviewBlock,
  CardProfileBlock,
  CardElicitBlock,
  CardWorkflowDiffBlock,
  CardWorkflowRunBlock,
  CardWorkflowTemplateInstallBlock,
  WorkflowStepRowBlock,
  WorkflowStepRow,
  RunStatusLite,
  ActionHandler,
  ApprovalLiveState,
  BlockKitDoc,
} from '../types';

interface CommonActionProps {
  onAction: ActionHandler;
  source: BlockKitDoc['source'];
  /** Two-way binding Phase 1 — fired per edit with (field, value); the app streams it to the
   *  widget-draft endpoint so the agent can read in-progress input. Optional. */
  onFieldChange?: (field: string, value: unknown) => void;
}

// ── card.notice (WIDGET-SURFACES §6.9 Conv-2) ───────────────────────────────

const NOTICE_TONE: Record<CardNoticeBlock['tone'], string> = {
  info: 'border-border bg-surface-1',
  warning: 'border-warning/40 bg-warning/5',
  critical: 'border-destructive/40 bg-destructive/5',
  success: 'border-success/40 bg-success/5',
};

export function CardNoticeView({
  block,
  onAction,
  source,
}: { block: CardNoticeBlock } & CommonActionProps) {
  return (
    <div
      role="status"
      className={clsx('widget-card-notice flex flex-col gap-2 rounded-md border p-3', NOTICE_TONE[block.tone])}
    >
      <div className="text-sm font-semibold text-foreground">{block.title}</div>
      {block.body ? <div className="text-sm text-muted-foreground">{block.body}</div> : null}
      {block.actions && block.actions.length ? (
        <div className="flex flex-wrap gap-2 pt-0.5">
          {/* Reuse ButtonBlockView so notice actions get the exact button styling
              + confirm-dialog support, routed through the same onAction. */}
          {block.actions.map((a) => (
            <ButtonBlockView key={a.action_id} block={{ type: 'button', ...a }} onAction={onAction} source={source} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ── card.receipt (WIDGET-SURFACES §6.9 Conv-2) ──────────────────────────────

export function CardReceiptView({ block }: { block: CardReceiptBlock }) {
  const status = block.status ?? 'ok';
  const glyph = status === 'failed' ? '✕' : status === 'pending' ? '…' : '✓';
  const glyphTone =
    status === 'failed' ? 'text-destructive' : status === 'pending' ? 'text-muted-foreground' : 'text-success';
  return (
    <div className="widget-card-receipt flex flex-col gap-1.5 rounded-md border border-border bg-surface-1 p-3">
      <div className="flex items-center gap-2">
        <span className={clsx('shrink-0 text-sm font-bold', glyphTone)} aria-hidden="true">{glyph}</span>
        <span className="flex-1 text-sm font-semibold text-foreground">{block.action}</span>
        {block.time ? <span className="shrink-0 text-xs text-muted-foreground">{block.time}</span> : null}
      </div>
      {block.fields && block.fields.length ? (
        <dl className="flex flex-col gap-0.5 text-xs">
          {block.fields.map((f, i) => (
            <div key={i} className="flex justify-between gap-3">
              <dt className="text-muted-foreground">{f.label}</dt>
              <dd className="text-right text-foreground">{f.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {block.actor ? <div className="text-xs text-muted-foreground/80">by {block.actor}</div> : null}
    </div>
  );
}

// ── card.summary ───────────────────────────────────────────────────────────

export function CardSummaryView({ block }: { block: CardSummaryBlock }) {
  const wrap = (children: React.ReactNode) =>
    block.href ? (
      <a
        href={safeHref(block.href)}
        target="_blank"
        rel="noreferrer noopener"
        className="block no-underline"
      >
        {children}
      </a>
    ) : (
      <>{children}</>
    );

  return wrap(
    <div className="widget-card-summary flex gap-3 rounded-md border border-border bg-surface-1 p-3 hover:bg-surface-2 transition-colors">
      {block.thumbnail ? (
        <img
          src={block.thumbnail.src}
          alt={block.thumbnail.alt}
          loading="lazy"
          className="h-12 w-12 shrink-0 rounded-md object-cover"
        />
      ) : null}
      <div className="min-w-0 flex-1">
        {block.title ? <div className="truncate text-sm font-semibold text-foreground">{block.title}</div> : null}
        {block.body ? <div className="mt-0.5 text-sm text-muted-foreground line-clamp-2">{block.body}</div> : null}
        {block.fields && block.fields.length > 0 ? (
          <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">
            {block.fields.map((f, i) => (
              <Fragment key={i}>
                <dt className="text-muted-foreground">{f.label}</dt>
                <dd className="break-all font-mono text-foreground">{f.value}</dd>
              </Fragment>
            ))}
          </dl>
        ) : null}
        {block.footer ? (
          <div className="mt-1 text-xs text-muted-foreground/80">{block.footer}</div>
        ) : null}
      </div>
    </div>,
  );
}

// Semantic tone → status-dot token. Kept inside the engine (the host's T5 tokens are present at
// render time) so producers carry only the SEMANTIC tone, never an app status word or a color.
const STATUS_TONE_DOT: Record<NonNullable<CardStatusRow['tone']>, string> = {
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  offline: 'bg-offline',
  neutral: 'bg-muted-foreground/50',
};

export function CardStatusView({ block }: { block: CardStatusBlock }) {
  return (
    <div className="widget-card-status overflow-hidden rounded-md border border-border bg-surface-1 text-sm">
      {block.title ? (
        <div className="border-b border-border bg-surface-2 px-3 py-1.5 text-xs font-semibold text-foreground">
          {block.title}
        </div>
      ) : null}
      <ul className="divide-y divide-border">
        {block.rows.map((r, i) => (
          <li key={i} className="flex items-center gap-2 px-3 py-1.5">
            <span
              className={clsx('h-2 w-2 shrink-0 rounded-full', STATUS_TONE_DOT[r.tone ?? 'neutral'])}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{r.label}</span>
            {r.sublabel ? <span className="shrink-0 truncate text-muted-foreground">{r.sublabel}</span> : null}
            {r.state ? <span className="shrink-0 text-xs text-muted-foreground">{r.state}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ── card.preview (AGENT-PREVIEW-AND-SERVICE-EXPOSURE) ────────────────────────

export function CardPreviewView({ block }: { block: CardPreviewBlock }) {
  const closed = block.status === 'closed';
  return (
    <div className="widget-card-preview flex items-center gap-3 rounded-md border border-border bg-surface-1 p-3">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold text-foreground">
          {block.name || 'Preview'}
          <span className="ml-1 font-normal text-muted-foreground">· :{block.port}</span>
        </div>
        <div className="mt-0.5 truncate text-xs text-muted-foreground">{block.url}</div>
      </div>
      {closed ? (
        <span className="shrink-0 rounded-md border border-border px-3 py-1.5 text-sm text-muted-foreground">
          Closed
        </span>
      ) : (
        <a
          href={safeHref(block.url)}
          target="_blank"
          rel="noreferrer noopener"
          className="shrink-0 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground no-underline transition-colors hover:bg-primary/90"
        >
          Open preview ↗
        </a>
      )}
    </div>
  );
}

// ── card.profile (AGENT-TOOL-PLANE.md §12 Phase 14a) ─────────────────────────

const PROFILE_KIND_BADGE: Record<NonNullable<CardProfileBlock['kind']>, string> = {
  // Oracle = the flagship Nomik agent → the ONE legit "rare brand-moment" teal use
  // (§1). Text uses --signature-ink (the contrast-safe teal-as-text shade per §2),
  // not the fill token, so the label survives light mode.
  oracle: 'border-signature/40 text-signature-ink',
  specialist: 'border-border text-muted-foreground',
};

function profileInitials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  const seed = parts.map((p) => p[0] || '').join('').toUpperCase();
  return seed || '·';
}

export function CardProfileView({ block }: { block: CardProfileBlock }) {
  const kindLabel = block.kind ? block.kind[0]?.toUpperCase() + block.kind.slice(1) : null;
  const body = (
    <div
      data-agent-id={block.id}
      className="widget-card-profile flex gap-3 rounded-md border border-border bg-surface-1 p-3 hover:bg-surface-2 transition-colors"
    >
      {block.avatar_url ? (
        <img
          src={block.avatar_url}
          alt={block.alias || block.name}
          loading="lazy"
          className="h-10 w-10 shrink-0 rounded-md object-cover"
        />
      ) : (
        <div
          aria-hidden
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-surface-2 text-sm font-semibold text-muted-foreground"
        >
          {profileInitials(block.alias || block.name)}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold text-foreground">{block.name}</span>
          {block.alias && block.alias !== block.name ? (
            <span className="truncate text-xs text-muted-foreground">@{block.alias}</span>
          ) : null}
          {kindLabel && block.kind ? (
            <span
              data-testid="profile-kind-badge"
              data-kind={block.kind}
              className={clsx(
                'shrink-0 rounded border px-1.5 py-0.5 text-label-xs font-bold uppercase tracking-wide',
                PROFILE_KIND_BADGE[block.kind],
              )}
            >
              {kindLabel}
            </span>
          ) : null}
        </div>
        {block.role ? (
          <div className="mt-0.5 text-xs text-muted-foreground">{block.role}</div>
        ) : null}
        {block.persona_summary ? (
          <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-sm text-muted-foreground">
            {block.persona_summary}
          </p>
        ) : null}
        {block.tagline ? (
          <div className="mt-1 text-xs text-muted-foreground/80">{block.tagline}</div>
        ) : null}
      </div>
    </div>
  );

  if (block.href) {
    return (
      <a href={safeHref(block.href)} className="block no-underline">
        {body}
      </a>
    );
  }
  return body;
}

// ── card.elicit (AGENT-TOOL-PLANE.md §13 Phase 15) ──────────────────────────
//
// Renders an `ask_user` question with an input control matched to `input_type`. Submit posts
// `{value}` (a string, string[], boolean, or object depending on input_type) to the producer-
// declared `submit_action_id` path. The chat surface's widgetActionRouter forwards to
// runtime-api's `/v1/asks/:askId/answer`, which validates server-side and publishes a
// `user_answer` inbox message back to the asker. Per D-ASK-3 the runtime-api's KV CAS check
// makes the click first-click-wins; per D64 the agent observes the answer via inbox, never the
// click itself.
//
// Composite forms (D-ASK-1) walk `schema.properties` and emit one row per property: string →
// text input, enum → select, boolean → checkbox. Per-field cap of 8 enforced server-side.

export function CardElicitView({
  block,
  onAction,
  source,
  onFieldChange,
}: { block: CardElicitBlock } & CommonActionProps) {
  // D-ASK-10 (2026-05-31) — wizard is its own component so the single-question state machine
  // below stays uncluttered. Dispatch up-front; everything below only runs for non-wizard kinds.
  if (block.input_type === 'wizard') {
    return <WizardElicitView block={block} onAction={onAction} source={source} onFieldChange={onFieldChange} />;
  }
  // ASK-STATEFUL (2026-06-14) — when the durable living-widget v2 doc carries an answer (written by
  // runtime-api on /asks/:id/answer), seed the controls from it so a REMOUNTED/RELOADED card shows
  // what was chosen instead of the default, and lock to a terminal phase. Without this the answered
  // state lived only in local React state and a channel switch re-prompted. `answer_value` shape
  // mirrors the submit payload per input_type (string · string[] · composite object).
  const answeredString = typeof block.answer_value === 'string' ? block.answer_value : undefined;
  const answeredArray = Array.isArray(block.answer_value) ? (block.answer_value as string[]) : undefined;
  const answeredObject = block.answer_value && typeof block.answer_value === 'object' && !Array.isArray(block.answer_value)
    ? (block.answer_value as Record<string, unknown>)
    : undefined;
  // Each input_type owns its own local state. We hoist via discriminated branches below; for
  // composite, state is a Record<key,value> over schema.properties.
  const [textValue, setTextValue] = useState<string>(
    answeredString ?? (typeof block.default_value === 'string' ? block.default_value : ''),
  );
  const initialMulti: ReadonlyArray<string> = answeredArray ?? (Array.isArray(block.default_value)
    ? block.default_value
    : []);
  const [multiValue, setMultiValue] = useState<ReadonlyArray<string>>(initialMulti);
  const [singleValue, setSingleValue] = useState<string>(
    answeredString ?? (typeof block.default_value === 'string'
      ? block.default_value
      : block.options?.[0]?.value ?? ''),
  );
  // Pre-fill: seed each composite field from its JSON-schema `default` so an agent can hand the
  // operator a partially-filled form (mirrors default_value seeding for the single-input kinds).
  // An answered card overlays the submitted values on top of the defaults.
  const [compositeValue, setCompositeValue] = useState<Record<string, unknown>>(() => {
    const props = (block.schema && typeof block.schema === 'object'
      ? (block.schema as { properties?: Record<string, { default?: unknown }> }).properties
      : undefined) ?? {};
    const init: Record<string, unknown> = {};
    for (const [k, s] of Object.entries(props)) {
      if (s && typeof s === 'object' && s.default !== undefined) init[k] = s.default;
    }
    return answeredObject ? { ...init, ...answeredObject } : init;
  });
  // Three-phase state machine so the button can show real progress. The prior version flipped
  // `submitted=true` on click which jumped straight to the past-tense label with no in-flight
  // signal — a 1-3s POST round-trip felt like the click was inert. `submitting` / `skipping`
  // now bind to the inflight promise; `submitted` / `skipped` only land on resolution.
  type Phase = 'idle' | 'submitting' | 'skipping' | 'submitted' | 'skipped';
  // The durable answered status (when present) is authoritative + terminal — it wins over the local
  // phase so the lock survives a remount (local state resets to 'idle', but the doc still says
  // answered). Mirrors how CardApprovalView derives its terminal state from liveState.
  const serverPhase: Phase | undefined = block.answered_status === 'answered' ? 'submitted'
    : block.answered_status === 'declined' ? 'skipped' : undefined;
  const [phase, setPhase] = useState<Phase>(serverPhase ?? 'idle');
  const effectivePhase = serverPhase ?? phase;
  const isBusy = effectivePhase === 'submitting' || effectivePhase === 'skipping';
  const isDone = effectivePhase === 'submitted' || effectivePhase === 'skipped';
  const isLocked = isBusy || isDone;

  const submit = (value: unknown) => {
    if (isLocked) return;
    setPhase('submitting');
    void Promise.resolve(onAction({ actionId: block.submit_action_id, value, source }))
      .finally(() => setPhase('submitted'));
  };

  const skip = () => {
    if (!block.skip_action_id || isLocked) return;
    setPhase('skipping');
    void Promise.resolve(onAction({ actionId: block.skip_action_id, value: { declined: true }, source }))
      .finally(() => setPhase('skipped'));
  };

  const toggleMulti = (val: string) => {
    const next = multiValue.includes(val) ? multiValue.filter((v) => v !== val) : [...multiValue, val];
    setMultiValue(next);
    onFieldChange?.('value', next); // stream the multi-select set to the widget draft
  };

  const inputClass = clsx(
    'rounded-md border border-border bg-surface-2 px-2 py-1.5 text-sm text-foreground',
    'placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-brand',
  );

  let control: React.ReactNode;
  let onSubmit: () => void;
  switch (block.input_type) {
    case 'text':
      onSubmit = () => submit(textValue);
      control = (
        <input
          type="text"
          value={textValue}
          onChange={(e) => { setTextValue(e.target.value); onFieldChange?.('value', e.target.value); }}
          onKeyDown={(e) => { if (e.key === 'Enter') onSubmit(); }}
          className={inputClass}
          disabled={isLocked}
        />
      );
      break;
    case 'select':
    case 'exclusive':
      onSubmit = () => submit(singleValue);
      // `exclusive` uses radio-style chips (better for 2–4 options); `select` is a dropdown.
      control = block.input_type === 'exclusive'
        ? (
          <div className="flex flex-wrap gap-2">
            {(block.options ?? []).map((opt) => (
              <button
                key={opt.value}
                type="button"
                disabled={isLocked}
                onClick={() => { setSingleValue(opt.value); onFieldChange?.('value', opt.value); }}
                title={opt.description}
                className={clsx(
                  'inline-flex h-8 items-center rounded-md border px-3 text-sm font-medium transition-colors',
                  singleValue === opt.value
                    ? 'border-brand bg-brand/10 text-brand-ink'
                    : 'border-border bg-surface-2 text-foreground hover:bg-surface-1',
                  isLocked ? 'opacity-60' : '',
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )
        : (
          <select
            className="h-8 rounded-md border border-border bg-surface-2 px-2 text-sm text-foreground"
            value={singleValue}
            disabled={isLocked}
            onChange={(e) => { setSingleValue(e.target.value); onFieldChange?.('value', e.target.value); }}
          >
            {(block.options ?? []).map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        );
      break;
    case 'multiselect':
    case 'checkbox':
      onSubmit = () => submit(multiValue);
      control = (
        <div className="flex flex-col gap-1.5">
          {(block.options ?? []).map((opt) => (
            <label key={opt.value} className="flex items-start gap-2 text-sm text-foreground cursor-pointer">
              <input
                type="checkbox"
                checked={multiValue.includes(opt.value)}
                onChange={() => toggleMulti(opt.value)}
                disabled={isLocked}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium">{opt.label}</span>
                {opt.description ? (
                  <span className="block text-xs text-muted-foreground">{opt.description}</span>
                ) : null}
              </span>
            </label>
          ))}
        </div>
      );
      break;
    case 'composite': {
      const properties = (block.schema && typeof block.schema === 'object'
        ? (block.schema as { properties?: Record<string, { type?: string; enum?: string[]; description?: string; title?: string }> }).properties
        : undefined) ?? {};
      const fields = Object.entries(properties).slice(0, 8);  // D-ASK-1 cap
      onSubmit = () => submit(compositeValue);
      const setField = (k: string, v: unknown) => {
        setCompositeValue((prev) => ({ ...prev, [k]: v }));
        onFieldChange?.(k, v); // stream each composite field to the widget draft as the operator types
      };
      control = (
        <div className="flex flex-col gap-2">
          {fields.map(([key, schema]) => {
            const labelText = schema.title || key;
            if (schema.enum && schema.enum.length) {
              return (
                <label key={key} className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">{labelText}</span>
                  <select
                    value={typeof compositeValue[key] === 'string' ? String(compositeValue[key]) : (schema.enum[0] ?? '')}
                    disabled={isLocked}
                    onChange={(e) => setField(key, e.target.value)}
                    className="h-8 rounded-md border border-border bg-surface-2 px-2 text-sm text-foreground"
                  >
                    {schema.enum.map((v) => <option key={v} value={v}>{v}</option>)}
                  </select>
                </label>
              );
            }
            if (schema.type === 'boolean') {
              return (
                <label key={key} className="flex items-start gap-2 text-sm text-foreground cursor-pointer">
                  <input
                    type="checkbox"
                    checked={compositeValue[key] === true}
                    disabled={isLocked}
                    onChange={(e) => setField(key, e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>{labelText}</span>
                </label>
              );
            }
            return (
              <label key={key} className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">{labelText}</span>
                <input
                  type={schema.type === 'number' ? 'number' : 'text'}
                  value={typeof compositeValue[key] === 'string' || typeof compositeValue[key] === 'number'
                    ? String(compositeValue[key])
                    : ''}
                  disabled={isLocked}
                  onChange={(e) => setField(key, schema.type === 'number' ? Number(e.target.value) : e.target.value)}
                  className={inputClass}
                />
              </label>
            );
          })}
        </div>
      );
      break;
    }
  }

  return (
    <div
      data-ask-id={block.ask_id}
      data-testid="card-elicit"
      // `self-start` overrides the parent BlockKitRenderer's flex-column `align-items: stretch`
      // (which would otherwise force the card to the full row width). Combined with `w-fit` it
      // sizes the card to its intrinsic content; `max-w-full` keeps long content inside the
      // message row's bounds; `min-w-[18rem]` floors the width so option chips have room to
      // breathe even with a 2-word question.
      className="widget-card-elicit self-start overflow-hidden rounded-md border border-border bg-surface-1 w-fit max-w-full min-w-[18rem]"
    >
      <div className="border-b border-border px-3 py-2">
        <div className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {effectivePhase === 'submitting' || effectivePhase === 'skipping'
            ? 'Sending your answer…'
            : effectivePhase === 'submitted'
              ? 'Answered'
              : effectivePhase === 'skipped'
                ? 'Skipped'
                : 'Awaiting your input'}
        </div>
        <div className="mt-0.5 text-sm font-medium text-foreground whitespace-pre-wrap">
          {block.question}
        </div>
      </div>
      <div className="px-3 py-2">{control}</div>
      <div className="flex gap-2 border-t border-border px-3 py-2" data-testid="elicit-footer">
        {isDone ? (
          // Terminal state — release the CTA fill (mirrors WizardElicitView). Reads effectivePhase
          // (not local phase) so a remounted/reloaded answered card shows the right terminal label.
          <TerminalStatus
            label={effectivePhase === 'submitted' ? '✓ Submitted' : '↷ Skipped'}
            tone={effectivePhase === 'submitted' ? 'success' : 'muted'}
          />
        ) : (
          <>
            <button
              type="button"
              onClick={onSubmit}
              disabled={isLocked}
              aria-busy={phase === 'submitting'}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
            >
              {phase === 'submitting' ? <ElicitSpinner /> : null}
              {phase === 'submitting' ? 'Submitting…' : 'Submit'}
            </button>
            {block.skip_action_id ? (
              <button
                type="button"
                onClick={skip}
                disabled={isLocked}
                aria-busy={phase === 'skipping'}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md bg-transparent px-3 text-sm font-medium text-muted-foreground hover:bg-surface-2 disabled:opacity-60"
              >
                {phase === 'skipping' ? <ElicitSpinner /> : null}
                {phase === 'skipping' ? 'Skipping…' : 'Skip'}
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

// Terminal-state affordance — a resolved action releases its CTA fill (DESIGN_SYSTEM.md
// §1 corollary + §7 button lifecycle). A completed action is no longer a button you click;
// it's an inert status that occupies the button's slot. `success` → green (Connected /
// Submitted); `muted` → a neutral dismissal (Skipped). Never a faded CTA at rest — that
// styling is reserved for the momentary busy state (Connecting… / Submitting…).
function TerminalStatus({ label, tone = 'success' }: { label: string; tone?: 'success' | 'muted' }) {
  return (
    <span
      aria-disabled="true"
      className={clsx(
        'inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-sm font-medium',
        tone === 'success' ? 'border border-success/30 bg-success/15 text-success' : 'text-muted-foreground',
      )}
    >
      {label}
    </span>
  );
}

// Inline spinner so the widgets package stays dep-free of an icon library. Tailwind's
// animate-spin drives the rotation; currentColor inherits the button's text color (no extra
// theming hook).
function ElicitSpinner() {
  return (
    <svg
      className="h-3.5 w-3.5 animate-spin"
      viewBox="0 0 24 24"
      fill="none"
      role="presentation"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" opacity="0.25" />
      <path d="M22 12a10 10 0 0 1-10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

// ── card.elicit · WIZARD (D-ASK-10, 2026-05-31) ──────────────────────────────
//
// Multi-step variant. The wizard owns per-step values, navigation state, and the same three-phase
// submit machine as the single-question view. Each step's value type maps off its declared
// input_type: text → string, exclusive/select → string, multiselect/checkbox → string[]. The
// final POST body is `{ value: Record<step.id, stepAnswer> }`.

type WizardStepBlock = NonNullable<CardElicitBlock['steps']>[number];

function WizardElicitView({
  block,
  onAction,
  source,
  onFieldChange,
}: { block: CardElicitBlock } & CommonActionProps) {
  const steps: ReadonlyArray<WizardStepBlock> = block.steps ?? [];
  // Seed each step's initial value off its default_value (mirrors the single-question seeding).
  const initialValues: Record<string, unknown> = {};
  for (const step of steps) {
    if (step.input_type === 'multiselect' || step.input_type === 'checkbox') {
      initialValues[step.id] = Array.isArray(step.default_value) ? step.default_value : [];
    } else if (step.input_type === 'exclusive' || step.input_type === 'select') {
      initialValues[step.id] = typeof step.default_value === 'string'
        ? step.default_value
        : (step.options?.[0]?.value ?? '');
    } else {
      initialValues[step.id] = typeof step.default_value === 'string' ? step.default_value : '';
    }
  }

  // ASK-STATEFUL (2026-06-14) — the wizard submits a `Record<step.id, answer>`. When the durable
  // living-widget v2 doc echoes that record back as `answer_value`, overlay it on the per-step
  // defaults so a remounted/reloaded card shows the submitted answers (the summary below reads
  // these), and derive a terminal phase. See CardElicitView for the non-wizard counterpart.
  const answeredRecord = block.answer_value && typeof block.answer_value === 'object' && !Array.isArray(block.answer_value)
    ? (block.answer_value as Record<string, unknown>)
    : undefined;
  const [values, setValues] = useState<Record<string, unknown>>(
    answeredRecord ? { ...initialValues, ...answeredRecord } : initialValues,
  );
  const [stepIdx, setStepIdx] = useState(0);
  const [visited, setVisited] = useState<Set<number>>(() => new Set([0]));

  type Phase = 'idle' | 'submitting' | 'skipping' | 'submitted' | 'skipped';
  // The durable answered status (when present) is authoritative + terminal — it wins over the local
  // phase so the lock survives a remount (local state resets to 'idle', the doc still says answered).
  const serverPhase: Phase | undefined = block.answered_status === 'answered' ? 'submitted'
    : block.answered_status === 'declined' ? 'skipped' : undefined;
  const [phase, setPhase] = useState<Phase>(serverPhase ?? 'idle');
  const effectivePhase = serverPhase ?? phase;
  const isBusy = effectivePhase === 'submitting' || effectivePhase === 'skipping';
  const isDone = effectivePhase === 'submitted' || effectivePhase === 'skipped';
  const isLocked = isBusy || isDone;
  // For the submitted summary, prefer the durable answer record (covers a card answered by another
  // operator whose value arrives via overlay after this view mounted with empty local state).
  const displayValues = answeredRecord ? { ...values, ...answeredRecord } : values;

  const submit = () => {
    if (isLocked) return;
    setPhase('submitting');
    void Promise.resolve(onAction({ actionId: block.submit_action_id, value: values, source }))
      .finally(() => setPhase('submitted'));
  };

  const skip = () => {
    if (!block.skip_action_id || isLocked) return;
    setPhase('skipping');
    void Promise.resolve(onAction({ actionId: block.skip_action_id, value: { declined: true }, source }))
      .finally(() => setPhase('skipped'));
  };

  const goto = (idx: number) => {
    if (isLocked) return;
    if (idx < 0 || idx >= steps.length) return;
    // Only allow jumping to already-visited steps (no skipping ahead).
    if (!visited.has(idx) && idx > Math.max(...visited)) return;
    setStepIdx(idx);
    setVisited((prev) => { const next = new Set(prev); next.add(idx); return next; });
  };

  const onPrev = () => goto(stepIdx - 1);
  const onNext = () => {
    const next = stepIdx + 1;
    if (next < steps.length) {
      setStepIdx(next);
      setVisited((prev) => { const newSet = new Set(prev); newSet.add(next); return newSet; });
    } else {
      submit();
    }
  };

  const setStepValue = (id: string, v: unknown) => {
    setValues((prev) => ({ ...prev, [id]: v }));
    onFieldChange?.(id, v); // stream each step's value to the widget draft as the operator advances
  };

  const isLast = stepIdx === steps.length - 1;
  const current = steps[stepIdx];
  const headerLabel =
    effectivePhase === 'submitting' ? 'Sending your answer…'
    : effectivePhase === 'submitted' ? 'Answered'
    : effectivePhase === 'skipped' ? 'Skipped'
    : 'Awaiting your input';

  return (
    <div
      data-ask-id={block.ask_id}
      data-testid="card-elicit-wizard"
      // `self-start` overrides the parent BlockKitRenderer's flex-column `align-items: stretch`
      // (which would otherwise force the card to the full row width). Combined with `w-fit` it
      // sizes the card to its intrinsic content; `max-w-full` keeps long content inside the
      // message row's bounds; `min-w-[18rem]` floors the width so option chips have room to
      // breathe even with a 2-word question.
      className="widget-card-elicit self-start overflow-hidden rounded-md border border-border bg-surface-1 w-fit max-w-full min-w-[18rem]"
    >
      <div className="border-b border-border px-3 py-2">
        <div className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {headerLabel}
        </div>
        <div className="mt-0.5 text-sm font-medium text-foreground whitespace-pre-wrap">
          {block.question}
        </div>
      </div>
      {steps.length > 0 ? (
        <div className="flex flex-wrap gap-1 border-b border-border px-3 py-2" data-testid="elicit-tabs">
          {steps.map((s, i) => {
            const isActive = i === stepIdx && !isDone;
            const isAnswered = isDone || (visited.has(i) && i < stepIdx);
            const isJumpable = !isLocked && (visited.has(i) || i <= Math.max(...visited));
            return (
              <button
                key={s.id}
                type="button"
                disabled={!isJumpable}
                onClick={() => goto(i)}
                className={clsx(
                  'inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors',
                  isActive && 'border-b-2 border-brand text-brand-ink',
                  !isActive && isAnswered && 'text-foreground',
                  !isActive && !isAnswered && 'text-muted-foreground',
                  isJumpable ? 'hover:bg-surface-2' : 'cursor-default',
                )}
              >
                <span className="inline-flex h-4 w-4 items-center justify-center">
                  {isAnswered ? '✓' : i + 1}
                </span>
                <span>{s.title}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="px-3 py-2">
        {isDone ? (
          // Submitted state per D-ASK-10 (operator pick): keep all tabs visible (already rendered
          // above with ✓), body shows a labelled summary of every step's final answer.
          <div className="flex flex-col gap-1.5">
            {steps.map((s) => (
              <div key={s.id} className="flex items-baseline gap-2 text-sm">
                <span className="min-w-[5rem] text-xs uppercase tracking-wide text-muted-foreground">{s.title}</span>
                <span className="text-foreground">{formatAnswer(displayValues[s.id])}</span>
              </div>
            ))}
          </div>
        ) : current ? (
          <WizardStep step={current} value={values[current.id]} onChange={(v) => setStepValue(current.id, v)} disabled={isLocked} />
        ) : null}
      </div>
      <div className="flex items-center gap-2 border-t border-border px-3 py-2" data-testid="elicit-footer">
        {!isDone ? (
          <>
            <button
              type="button"
              onClick={onPrev}
              disabled={isLocked || stepIdx === 0}
              className="inline-flex h-8 items-center justify-center rounded-md bg-transparent px-3 text-sm font-medium text-muted-foreground hover:bg-surface-2 disabled:opacity-40"
            >
              ← Previous
            </button>
            <div className="flex-1" />
            <button
              type="button"
              onClick={onNext}
              disabled={isLocked}
              aria-busy={phase === 'submitting'}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
            >
              {phase === 'submitting' ? <ElicitSpinner /> : null}
              {phase === 'submitting' ? 'Submitting…' : isLast ? 'Submit' : 'Next →'}
            </button>
            {block.skip_action_id ? (
              <button
                type="button"
                onClick={skip}
                disabled={isLocked}
                aria-busy={phase === 'skipping'}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md bg-transparent px-3 text-sm font-medium text-muted-foreground hover:bg-surface-2 disabled:opacity-60"
              >
                {phase === 'skipping' ? <ElicitSpinner /> : null}
                {phase === 'skipping' ? 'Skipping…' : 'Skip'}
              </button>
            ) : null}
          </>
        ) : (
          <TerminalStatus
            label={effectivePhase === 'submitted' ? '✓ Submitted' : '↷ Skipped'}
            tone={effectivePhase === 'submitted' ? 'success' : 'muted'}
          />
        )}
      </div>
    </div>
  );
}

function WizardStep({
  step,
  value,
  onChange,
  disabled,
}: {
  step: WizardStepBlock;
  value: unknown;
  onChange: (v: unknown) => void;
  disabled: boolean;
}) {
  const inputClass = clsx(
    'rounded-md border border-border bg-surface-2 px-2 py-1.5 text-sm text-foreground',
    'placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-brand',
  );
  const question = step.question ?? step.title;
  let control: React.ReactNode;
  if (step.input_type === 'text') {
    control = (
      <input
        type="text"
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
        placeholder={step.placeholder}
        disabled={disabled}
        className={inputClass}
      />
    );
  } else if (step.input_type === 'exclusive') {
    const sv = typeof value === 'string' ? value : '';
    control = (
      <div className="flex flex-wrap gap-2">
        {(step.options ?? []).map((opt) => (
          <button
            key={opt.value}
            type="button"
            disabled={disabled}
            onClick={() => onChange(opt.value)}
            title={opt.description}
            className={clsx(
              'inline-flex h-8 items-center rounded-md border px-3 text-sm font-medium transition-colors',
              sv === opt.value
                ? 'border-brand bg-brand/10 text-brand-ink'
                : 'border-border bg-surface-2 text-foreground hover:bg-surface-1',
              disabled ? 'opacity-60' : '',
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>
    );
  } else if (step.input_type === 'select') {
    const sv = typeof value === 'string' ? value : '';
    control = (
      <select
        className="h-8 rounded-md border border-border bg-surface-2 px-2 text-sm text-foreground"
        value={sv}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        {(step.options ?? []).map((opt) => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
    );
  } else {
    // multiselect / checkbox — same control, posted as string[].
    const arr: ReadonlyArray<string> = Array.isArray(value) ? (value as string[]) : [];
    const toggle = (v: string) =>
      onChange(arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
    control = (
      <div className="flex flex-col gap-1.5">
        {(step.options ?? []).map((opt) => (
          <label key={opt.value} className="flex items-start gap-2 text-sm text-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={arr.includes(opt.value)}
              onChange={() => toggle(opt.value)}
              disabled={disabled}
              className="mt-0.5"
            />
            <span>
              <span className="font-medium">{opt.label}</span>
              {opt.description ? (
                <span className="block text-xs text-muted-foreground">{opt.description}</span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="text-sm font-medium text-foreground">{question}</div>
      {control}
    </div>
  );
}

function formatAnswer(v: unknown): string {
  if (v === undefined || v === null || v === '') return '—';
  if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
  return String(v);
}

// ── card.list ──────────────────────────────────────────────────────────────

export function CardListView({ block }: { block: CardListBlock }) {
  return (
    <div className="widget-card-list rounded-md border border-border bg-surface-1">
      {block.title ? (
        <div className="border-b border-border px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {block.title}
        </div>
      ) : null}
      <ul className="divide-y divide-border">
        {block.items.map((item, i) => {
          const inner = (
            <div className="flex items-center justify-between px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-foreground">{item.title}</div>
                {item.subtitle ? (
                  <div className="truncate text-xs text-muted-foreground">{item.subtitle}</div>
                ) : null}
              </div>
              {item.rightText ? (
                <div className="ml-2 shrink-0 text-xs text-muted-foreground">{item.rightText}</div>
              ) : null}
            </div>
          );
          return (
            <li key={i}>
              {item.href ? (
                <a
                  href={safeHref(item.href)}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="block no-underline hover:bg-surface-2"
                >
                  {inner}
                </a>
              ) : (
                inner
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ── card.metric ────────────────────────────────────────────────────────────

const trendGlyph: Record<NonNullable<CardMetricBlock['trend']>, string> = {
  up: '▲',
  down: '▼',
  flat: '—',
};

const trendColor: Record<NonNullable<CardMetricBlock['trend']>, string> = {
  up: 'text-positive-ink',
  down: 'text-destructive',
  flat: 'text-muted-foreground',
};

export function CardMetricView({ block }: { block: CardMetricBlock }) {
  const trend = block.trend;
  return (
    <div className="widget-card-metric rounded-md border border-border bg-surface-1 px-3 py-2">
      <div className="text-xs uppercase tracking-wide text-muted-foreground">{block.label}</div>
      <div className="mt-1 flex items-baseline gap-2">
        <div className="text-2xl font-semibold text-foreground tabular-nums">{block.value}</div>
        {block.delta || trend ? (
          <div className={clsx('text-xs tabular-nums', trend ? trendColor[trend] : 'text-muted-foreground')}>
            {trend ? <span className="mr-0.5">{trendGlyph[trend]}</span> : null}
            {block.delta}
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ── card.diff ──────────────────────────────────────────────────────────────

export function CardDiffView({ block }: { block: CardDiffBlock }) {
  return (
    <div className="widget-card-diff rounded-md border border-border bg-surface-1 overflow-hidden">
      <div className="border-b border-border px-3 py-2 text-xs font-semibold text-muted-foreground">
        {block.title}
      </div>
      <pre className="overflow-x-auto p-3 text-xs leading-snug">
        {block.hunks.map((hunk, i) => (
          <code key={i} className="block">
            {hunk.split('\n').map((line, j) => {
              const sigil = line[0];
              const cls =
                sigil === '+'
                  ? 'bg-positive-tint text-positive-ink'
                  : sigil === '-'
                    ? 'bg-destructive/10 text-destructive'
                    : sigil === '@'
                      ? 'bg-brand/10 text-brand-ink'
                      : '';
              return (
                <span key={j} className={clsx('block', cls)}>
                  {line || ' '}
                </span>
              );
            })}
          </code>
        ))}
      </pre>
    </div>
  );
}

// ── card.connect (the load-bearing one for chat-driven connect) ────────────

const ctaModeBadge: Record<CardConnectBlock['cta']['mode'], string> = {
  oauth: 'OAuth',
  api_key: 'API key',
  wif: 'Federation',
};

// ── WS-WORKFLOWS Phase 3 — workflow widgets ────────────────────────────────
//
// block.workflow_step  — single-row atom for workflow runs/diffs; doubles
//                        as the row primitive in card.workflow_diff +
//                        card.workflow_run.
// card.workflow_diff   — proposal preview rendered when an agent calls
//                        workflow_propose. Approve/Reject hit the same
//                        resolve_approval pipeline the connector cards use.
// card.workflow_run    — live in-flight status; Cancel hits
//                        POST /v1/workspaces/:ws/workflow-runs/:runId/cancel.
//                        Updates land via the workspace-web run-stream WS.
// card.workflow_template_install — stub for v2 marketplace; renders a
//                        coming-soon placeholder. v1 templates auto-install
//                        via the provisioner (WS-WORKFLOWS Phase 5).

const STEP_STATUS_CLASS: Record<NonNullable<WorkflowStepRow['status']>, string> = {
  pending: 'bg-muted text-muted-foreground',
  running: 'bg-warning text-warning-foreground',
  success: 'bg-success text-success-foreground',
  failed: 'bg-destructive text-destructive-foreground',
  skipped: 'bg-muted text-muted-foreground',
  gated: 'bg-info text-info-foreground',
};

const RUN_STATUS_CLASS: Record<RunStatusLite, string> = {
  pending: 'bg-muted text-muted-foreground',
  running: 'bg-warning text-warning-foreground',
  success: 'bg-success text-success-foreground',
  failed: 'bg-destructive text-destructive-foreground',
  gated: 'bg-info text-info-foreground',
  timed_out: 'bg-destructive text-destructive-foreground',
  budget_exceeded: 'bg-destructive text-destructive-foreground',
  cancelled: 'bg-muted text-muted-foreground',
};

const TERMINAL_RUN_STATUS: ReadonlySet<RunStatusLite> = new Set<RunStatusLite>([
  'success', 'failed', 'cancelled', 'timed_out', 'budget_exceeded',
]);

function WorkflowStepRowInner({ step }: { step: WorkflowStepRow }) {
  const label = step.name || step.step_id;
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-foreground">{label}</div>
        <div className="truncate text-code-xs text-muted-foreground">
          {step.kind}
          {step.summary ? ` · ${step.summary}` : ''}
          {step.duration_ms ? ` · ${formatDurationMs(step.duration_ms)}` : ''}
        </div>
      </div>
      {step.status ? (
        <span
          className={clsx(
            'shrink-0 rounded-full px-2 py-0.5 text-label-xs font-semibold uppercase tracking-wide',
            STEP_STATUS_CLASS[step.status],
          )}
        >
          {step.status}
        </span>
      ) : null}
    </div>
  );
}

export function WorkflowStepRowView({ block }: { block: WorkflowStepRowBlock }) {
  return (
    <div className="widget-block-workflow-step rounded-md border border-border bg-surface-1 px-3">
      <WorkflowStepRowInner step={block.step} />
    </div>
  );
}

// ── card.approval (D-APPROVAL-INLINE — APPROVAL-FLOW-REDESIGN v0.3.0) ─────
//
// Polymorphic widget — renders a distinct footer per canonical state
// (D-AP-7 / D-AP-17). The card surfaces the full server-side lifecycle so
// the operator sees the truth, not a 3-bucket collapse:
//   • pending      → Approve/Deny buttons (default)
//   • approved     → "Approved by @X · time" (or hire-aware footer)
//   • carrying-out → spinner + "Carrying out…" (D-AG-5 / D-AP-1 server-execute in flight)
//   • executed     → "Executed · result" with a structured receipt
//   • failed       → red panel + failureDetail (operator decides retry vs escalate)
//   • denied       → "Denied by @X · reason"
//   • expired      → "Expired" + re-request affordance
//   • cancelled    → "Cancelled" tile
// Hire-flagged approvals layer the HireStatusFooter on top of `approved`.
//
// When `liveState` is undefined the renderer falls back to legacy buttons
// (graceful degradation for callers that haven't wired the state hook yet).
export function CardApprovalView({
  block,
  onAction,
  source,
  liveState,
}: { block: CardApprovalBlock; liveState?: ApprovalLiveState } & CommonActionProps) {
  const status: ApprovalLiveState['status'] = liveState?.status ?? 'pending';

  // Settled, non-hire approvals collapse to a compact one-line receipt that
  // names the terminal status. The pending layout (with risk badge, evidence,
  // expiry) stays for `pending` and for `carrying-out` (in-flight needs the
  // full context to read the spinner). Hire-flagged approvals always render
  // the full layout so the HireStatusFooter has room.
  const compactStatuses: ReadonlyArray<ApprovalLiveState['status']> = [
    'approved', 'denied', 'executed', 'failed', 'expired', 'cancelled',
  ];
  if (compactStatuses.includes(status) && !liveState?.hire) {
    return (
      <CompactApprovalReceipt
        block={block}
        liveState={liveState}
        status={status}
      />
    );
  }

  // LAYOUT_AND_UX §6/§8 — a pending approval means "a human decision is required here."
  // Magenta glow is reserved for irreversible/consequential actions (HIGH_RISK); a
  // non-irreversible sign-off uses cyan, no magenta. Settled states already returned a
  // neutral receipt above, so the glow only ever fires while a decision is actually waiting.
  const pendingDecision = status === 'pending';
  const consequential = !!block.risk_category && HIGH_RISK.has(block.risk_category);
  return (
    <div
      className={clsx(
        'widget-card-approval overflow-hidden rounded-md border',
        pendingDecision
          ? consequential
            ? 'border-consequential-border border-l-2 border-l-consequential bg-surface-3 shadow-[inset_0_0_0_1px_var(--consequential-tint),var(--shadow-glow-consequential)]'
            : 'border-brand-tint border-l-2 border-l-brand bg-surface-3 shadow-md'
          : 'border-border bg-surface-1',
      )}
    >
      <div className="border-b border-border px-3 py-2">
        <div className="flex items-center gap-2">
          <div className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {approvalHeaderLabel(status, block.requester_label)}
          </div>
          {block.risk_category ? <RiskBadge category={block.risk_category} /> : null}
        </div>
        <div className="mt-0.5 text-sm font-semibold text-foreground">{block.action}</div>
        {block.evidence_summary ? (
          <div className="mt-1 text-xs text-foreground/80">{block.evidence_summary}</div>
        ) : null}
        {/* CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — WHOSE account this touches,
            shown at the decision moment (parity with the ApprovalDock). The whole point: the operator
            approves a personal-mailbox action seeing it's a personal account, not blind. */}
        {block.acting_scope === 'personal' ? (
          <div className="mt-1 flex items-center gap-1 text-xs text-foreground/80">
            <span aria-hidden>🔑</span>
            <span>Acts as a <strong>personal</strong> connection{block.acting_account_email ? <> — <span className="font-medium">{block.acting_account_email}</span></> : null}</span>
          </div>
        ) : block.acting_scope === 'workspace' ? (
          <div className="mt-1 flex items-center gap-1 text-xs text-foreground/80">
            <span aria-hidden>🔑</span>
            <span>Acts as the <strong>workspace</strong> connection (shared)</span>
          </div>
        ) : null}
        {/* APPROVAL-FLOW-REDESIGN v0.4 — when the action label carries a verb
            suffix in parens (e.g. "google_workspace.gmail_api (send)"), show a
            standing-grant footer so the operator sees the verb-scope semantic
            at a glance: this approval doesn't authorize just THIS call, it
            authorizes the VERB for the agent until revoked. */}
        {status === 'pending' && /\((read|write|send|admin)\)$/i.test(block.action) ? (
          <div className="mt-2 flex items-start gap-1.5 rounded border border-brand/20 bg-brand/[0.04] px-2 py-1 text-label-xs text-brand-ink/90">
            <span aria-hidden>🔑</span>
            <span>Approving creates a <strong>standing grant</strong> — future calls of the same verb run without re-approval until you revoke them in <em>Grants</em>.</span>
          </div>
        ) : null}
        <div className="mt-1 flex flex-wrap items-center gap-x-2 font-mono text-code-xs text-muted-foreground">
          <span>{block.approval_id}</span>
          {block.expires_at ? (
            <span className="not-italic" title={block.expires_at}>· expires {formatRelativeTime(block.expires_at)}</span>
          ) : null}
        </div>
        {block.details ? (
          <p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{block.details}</p>
        ) : null}
      </div>
      <ApprovalFooter
        block={block}
        liveState={liveState}
        status={status}
        onAction={onAction}
        source={source}
      />
    </div>
  );
}

// ACTION-APPROVAL-GATE.md P3 — a small colour-coded chip so the operator decides
// on the CONSEQUENCE class, not just the prose. High-consequence categories
// (money/destructive/release) get the signature accent; the rest stay muted.
const HIGH_RISK = new Set(['money', 'destructive', 'release']);
const RISK_LABEL: Record<NonNullable<CardApprovalBlock['risk_category']>, string> = {
  money: 'Spend',
  outbound: 'Outbound',
  destructive: 'Destructive',
  access: 'Access',
  org: 'Org',
  release: 'Release',
  data: 'Data',
};
function RiskBadge({ category }: { category: NonNullable<CardApprovalBlock['risk_category']> }) {
  const high = HIGH_RISK.has(category);
  return (
    <span
      data-testid="approval-risk-badge"
      data-risk={category}
      className={`shrink-0 rounded border px-1.5 py-0.5 text-label-xs font-bold uppercase tracking-wide ${
        high ? 'border-consequential/50 text-consequential-ink' : 'border-border text-muted-foreground'
      }`}
    >
      {RISK_LABEL[category]}
    </span>
  );
}

function approvalHeaderLabel(status: ApprovalLiveState['status'], requesterLabel?: string): string {
  const from = requesterLabel ? ` · from ${requesterLabel}` : '';
  switch (status) {
    case 'approved':     return `Approved${from}`;
    case 'denied':       return `Denied${from}`;
    case 'carrying-out': return `Carrying out${from}`;
    case 'executed':     return `Executed${from}`;
    case 'failed':       return `Failed${from}`;
    case 'expired':      return `Expired${from}`;
    case 'cancelled':    return `Cancelled${from}`;
    case 'pending':
    default:             return `Approval needed${from}`;
  }
}

// APPROVAL-FLOW-REDESIGN v0.3.0 — compact one-line receipt for settled,
// non-hire approvals. One renderer covers all six terminal states; the
// status-specific colour + glyph + auxiliary detail (deny reason, server-
// execute result, failure detail, re-request hint) are picked off the
// `liveState`. The pending + carrying-out + hire-flagged paths stay in the
// rich layout because they need the full context (risk badge, expiry,
// spinner, hire footer).
function CompactApprovalReceipt({
  block,
  liveState,
  status,
}: {
  block: CardApprovalBlock;
  liveState?: ApprovalLiveState;
  status: ApprovalLiveState['status'];
}) {
  const approverLabel = liveState?.approverLabel ?? 'the operator';
  const time = liveState?.resolvedAt ? formatRelativeTime(liveState.resolvedAt) : '';
  const surfaceClass =
    status === 'failed' || status === 'cancelled' ? 'bg-destructive/5 border-destructive/20'
    : status === 'expired' ? 'bg-warning/5 border-warning/20'
    : status === 'executed' ? 'bg-success/5 border-success/20'
    : 'bg-surface-2/30 border-border';
  const testId =
    status === 'denied' ? 'approval-footer-denied'
    : status === 'failed' ? 'approval-footer-failed'
    : status === 'expired' ? 'approval-footer-expired'
    : status === 'cancelled' ? 'approval-footer-cancelled'
    : status === 'executed' ? 'approval-footer-executed'
    : 'approval-footer-approved';
  const auxText =
    status === 'denied' ? liveState?.reason
    : status === 'failed' ? liveState?.failureDetail
    : status === 'cancelled' ? liveState?.reason
    : status === 'expired' ? 'Request a new approval if you still need this.'
    : null;
  const resultPreview = status === 'executed' ? renderResultPreview(liveState?.result) : null;
  return (
    <div
      data-approval-id={block.approval_id}
      data-testid={testId}
      title={block.details || block.action}
      className={clsx(
        'widget-card-approval flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md border px-3 py-1.5 text-xs text-muted-foreground',
        surfaceClass,
      )}
    >
      <span className="shrink-0 font-semibold text-foreground">
        {approvalHeaderLabel(status, block.requester_label)}
      </span>
      <span className="min-w-0 flex-1 truncate">{block.action}</span>
      {status !== 'expired' && status !== 'cancelled' ? (
        <span className="shrink-0 whitespace-nowrap">by {approverLabel}{time ? ` · ${time}` : ''}</span>
      ) : time ? (
        <span className="shrink-0 whitespace-nowrap">{time}</span>
      ) : null}
      {auxText ? (
        <div className="w-full whitespace-pre-wrap">{auxText}</div>
      ) : null}
      {resultPreview ? (
        <div className="w-full whitespace-pre-wrap font-mono text-code-xs text-foreground/80">{resultPreview}</div>
      ) : null}
    </div>
  );
}

function renderResultPreview(result: unknown): string | null {
  if (result === undefined || result === null) return null;
  if (typeof result === 'string') return result.length > 240 ? `${result.slice(0, 237)}…` : result;
  try {
    const json = JSON.stringify(result);
    return json.length > 240 ? `${json.slice(0, 237)}…` : json;
  } catch {
    return null;
  }
}

function ApprovalFooter({
  block,
  liveState,
  status,
  onAction,
  source,
}: {
  block: CardApprovalBlock;
  liveState?: ApprovalLiveState;
  status: ApprovalLiveState['status'];
} & CommonActionProps) {
  if (status === 'pending') {
    return <PendingApprovalFooter block={block} onAction={onAction} source={source} />;
  }

  const approverLabel = liveState?.approverLabel ?? 'the operator';
  const time = liveState?.resolvedAt ? formatRelativeTime(liveState.resolvedAt) : '';

  if (status === 'carrying-out') {
    return (
      <div className="border-t border-border bg-brand/5 px-3 py-2 space-y-1 text-xs text-muted-foreground" data-testid="approval-footer-carrying-out">
        <div>
          <span className="font-medium text-foreground">Approved</span> by {approverLabel}
          {time ? <span className="ml-1">· {time}</span> : null}
        </div>
        <div className="flex items-center gap-2 text-foreground">
          <span className="inline-block size-2 animate-pulse rounded-full bg-brand" aria-hidden="true" />
          <span>Carrying out the action…</span>
        </div>
      </div>
    );
  }

  // status === 'approved' — settled non-hire is handled by the compact
  // receipt above; this branch only fires when the rich layout was kept
  // (hire-flagged path).
  const hire = liveState?.hire;
  if (status === 'approved' && hire) {
    return <HireStatusFooter hire={hire} approverLabel={approverLabel} time={time} />;
  }
  // Defensive fallback — should never be hit because every non-pending,
  // non-carrying-out path either renders the compact receipt or the hire
  // footer. Render the plain approved tile rather than crash.
  return (
    <div className="border-t border-border bg-surface-2/30 px-3 py-2 text-xs text-muted-foreground" data-testid="approval-footer-approved">
      <span className="font-medium text-foreground">Approved</span> by {approverLabel}
      {time ? <span className="ml-1 text-muted-foreground">· {time}</span> : null}
    </div>
  );
}

// D-AP-19 (2026-06-01) — pending footer with real button states. Three reasons it lives in its
// own component rather than inline in ApprovalFooter:
//   1. needs local `pending`-action state for the optimistic in-flight render between click
//      and the KV/PG watcher pushing `carrying-out`/`approved`/etc. (without it the buttons
//      stay un-disabled and look untouched for the round-trip duration);
//   2. carries proper hover / active / focus-visible / disabled states on each button (the
//      prior inline render only had a single `hover:bg-signature/90` and no press feedback);
//   3. once the parent re-renders with `status !== 'pending'` the pending footer unmounts
//      entirely, so the local in-flight flag never needs explicit reset — the live state IS
//      the canonical source of truth (closes the operator's "what state is the card in if
//      another operator clicks first?" — the answer is whatever liveState reports, since this
//      component is gone the moment status flips).
function PendingApprovalFooter({
  block,
  onAction,
  source,
}: { block: CardApprovalBlock } & CommonActionProps) {
  const [pending, setPending] = useState<'approve' | 'deny' | null>(null);
  const isApproving = pending === 'approve';
  const isDenying = pending === 'deny';
  const inFlight = pending !== null;
  // §1 — color by CONSEQUENCE, not by the verb. A `request_approval` gate IS the
  // "a human must decide on something irreversible" moment, so its Approve wears the
  // magenta --consequential (matching the ApprovalCard pattern). The ONE cyan exception
  // is an explicit light-touch `review` gate — an informational check, not a commit.
  // Drives off the structured gate fields (legacy free-text cards have no gate_level →
  // default to the consequential treatment, since they came from request_approval).
  const consequentialGate = block.gate_level !== 'review';

  const fire = (kind: 'approve' | 'deny', actionId: string) => () => {
    if (inFlight) return;
    setPending(kind);
    void Promise.resolve(onAction({ actionId, source }));
    // No `.finally(setPending(null))` — the parent re-renders with the new `status` once the
    // server's KV watcher pushes the resolved state, and the whole pending footer unmounts.
    // If onAction errors silently (toast surfaces it), the card stays mounted but the failed
    // click stays disabled until the operator reloads — acceptable for the rare failure case
    // and prevents double-fires on flaky networks.
  };

  return (
    <div className="flex gap-2 border-t border-border px-3 py-2" data-testid="approval-footer-pending">
      <button
        type="button"
        onClick={fire('approve', block.approve_action_id)}
        disabled={inFlight}
        aria-busy={isApproving}
        className={clsx(
          'inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-sm font-medium shadow-sm transition-colors',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1',
          'disabled:cursor-not-allowed disabled:opacity-60 disabled:shadow-none',
          consequentialGate
            ? 'bg-consequential text-consequential-foreground hover:bg-consequential-hover active:bg-consequential-hover focus-visible:ring-consequential/40'
            : 'bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80 focus-visible:ring-primary/40',
        )}
      >
        {isApproving ? <ElicitSpinner /> : null}
        {isApproving ? 'Approving…' : 'Approve'}
      </button>
      <button
        type="button"
        onClick={fire('deny', block.deny_action_id)}
        disabled={inFlight}
        aria-busy={isDenying}
        className={clsx(
          'inline-flex h-8 items-center justify-center gap-1.5 rounded-md border px-3 text-sm font-medium transition-colors',
          'border-transparent bg-transparent text-muted-foreground',
          'hover:border-border hover:bg-surface-2 hover:text-foreground',
          'active:bg-surface-2/80',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
          'disabled:cursor-not-allowed disabled:opacity-60',
        )}
      >
        {isDenying ? <ElicitSpinner /> : null}
        {isDenying ? 'Denying…' : 'Deny'}
      </button>
    </div>
  );
}

function HireStatusFooter({
  hire,
  approverLabel,
  time,
}: {
  hire: NonNullable<ApprovalLiveState['hire']>;
  approverLabel: string;
  time: string;
}) {
  const baseRow = (
    <div className="text-xs text-muted-foreground">
      <span className="font-medium text-foreground">Approved</span> by {approverLabel}
      {time ? <span className="ml-1">· {time}</span> : null}
    </div>
  );
  switch (hire.state) {
    case 'AWAITING_APPROVAL':
    case 'APPROVED':
    case 'PROVISIONING':
      return (
        <div className="border-t border-border bg-surface-2/30 px-3 py-2 space-y-1" data-testid="approval-footer-hire-provisioning">
          {baseRow}
          <div className="flex items-center gap-2 text-xs text-foreground">
            <span className="inline-block size-2 animate-pulse rounded-full bg-brand" aria-hidden="true" />
            <span>Spinning up the <strong>{hire.role}</strong> agent…</span>
          </div>
        </div>
      );
    case 'ACTIVE':
      return (
        <div className="border-t border-border bg-success/10 px-3 py-2 space-y-1" data-testid="approval-footer-hire-active">
          {baseRow}
          <div className="flex items-center gap-2 text-xs text-foreground">
            <span className="inline-block size-2 rounded-full bg-success" aria-hidden="true" />
            <span><strong>{hire.role}</strong> agent is running{hire.agentId ? ` (id: ${shortenId(hire.agentId)})` : ''}.</span>
          </div>
        </div>
      );
    case 'BLOCKED_FLEET_DORMANT':
      return (
        <div className="border-t border-border bg-warning/10 px-3 py-2 space-y-1" data-testid="approval-footer-hire-blocked">
          {baseRow}
          <div className="flex items-center gap-2 text-xs text-foreground">
            <span className="inline-block size-2 rounded-full bg-warning" aria-hidden="true" />
            <span><strong>{hire.role}</strong> created but blocked — workspace needs an LLM connector.</span>
          </div>
        </div>
      );
    case 'FAILED':
      return (
        <div className="border-t border-border bg-destructive/10 px-3 py-2 space-y-1" data-testid="approval-footer-hire-failed">
          {baseRow}
          <div className="text-xs text-destructive">
            Hire failed: {hire.errorMessage ?? 'unknown error'}
          </div>
        </div>
      );
    case 'DENIED':
      // Unreachable in practice (approval.status would be 'denied' too) but
      // included for the exhaustive switch.
      return baseRow;
  }
}

function shortenId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  // Handle both past (resolvedAt) and future (expires_at) timestamps. Was clamping the delta
  // at 0 → any future date rendered as "0s ago" (operator saw "expires 0s ago" on a fresh
  // approval that wouldn't expire for 24h).
  const now = Date.now();
  const future = ts > now;
  const deltaSec = Math.round(Math.abs(ts - now) / 1000);
  if (deltaSec < 60) return future ? `in ${deltaSec}s` : `${deltaSec}s ago`;
  const min = Math.round(deltaSec / 60);
  if (min < 60) return future ? `in ${min}m` : `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return future ? `in ${hr}h` : `${hr}h ago`;
  return new Date(ts).toLocaleString();
}

/** Human-readable one-liner for the card's trigger so a human approving a
 *  `* * * * *` cron SEES it's a schedule (and how often) before clicking. */
function workflowTriggerSummary(
  trigger: CardWorkflowDiffBlock['trigger'],
): { label: string; detail?: string } | null {
  if (!trigger) return null;
  switch (trigger.kind) {
    case 'schedule':
      return { label: 'Schedule', detail: trigger.cron ? `${trigger.cron}${trigger.timezone ? ` · ${trigger.timezone}` : ''}` : undefined };
    case 'webhook':
      return { label: 'Webhook', detail: trigger.source };
    case 'internal':
      return { label: 'Internal event', detail: trigger.source };
    case 'agent_invoked':
      return { label: 'Invoked by an agent' };
    case 'manual':
      return { label: 'Manual — run on demand' };
    default:
      return { label: trigger.kind };
  }
}

export function CardWorkflowDiffView({
  block,
  onAction,
  source,
}: { block: CardWorkflowDiffBlock } & CommonActionProps) {
  // Local resolve state — card.workflow_diff has no server-pushed liveState (unlike
  // card.approval), so it settles on the outcome the host returns from onAction. This
  // closes the double-submit (buttons disable in-flight) + the dead-click/no-feedback
  // gaps: a resolved card shows a settled receipt and can't be re-clicked.
  const [phase, setPhase] = useState<'idle' | 'approving' | 'rejecting' | 'approved' | 'rejected' | 'error'>('idle');
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const inFlight = phase === 'approving' || phase === 'rejecting';
  const settled = phase === 'approved' || phase === 'rejected';
  const trig = workflowTriggerSummary(block.trigger);

  const fire = (kind: 'approve' | 'reject', actionId: string) => async () => {
    if (inFlight || settled) return;
    setPhase(kind === 'approve' ? 'approving' : 'rejecting');
    setErrMsg(null);
    try {
      const outcome = await Promise.resolve(onAction({ actionId, source }));
      // A host returning void is treated as success (it surfaces + throws on error
      // itself); a host returning { ok:false } lets us inline the failure on the card.
      if (outcome && typeof outcome === 'object' && 'ok' in outcome && !outcome.ok) {
        setPhase('error');
        setErrMsg(outcome.message ?? `Failed${outcome.status ? ` (${outcome.status})` : ''}`);
        return;
      }
      setPhase(kind === 'approve' ? 'approved' : 'rejected');
    } catch (e) {
      setPhase('error');
      setErrMsg(e instanceof Error ? e.message : 'Action failed');
    }
  };

  return (
    <div className="widget-card-workflow-diff overflow-hidden rounded-md border border-border bg-surface-1">
      <div className="border-b border-border px-3 py-2">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {block.change === 'create' ? 'Proposes a new workflow' : 'Proposes an update'}
            </div>
            <div className="mt-0.5 truncate text-sm font-semibold text-foreground">{block.workflow_name}</div>
            <div className="truncate font-mono text-code-xs text-muted-foreground">{block.workflow_id}</div>
          </div>
        </div>
        {trig ? (
          <div className="mt-1.5 flex items-center gap-1.5 text-label-xs text-muted-foreground">
            <span className="rounded bg-surface-2 px-1.5 py-0.5 font-medium text-foreground">{trig.label}</span>
            {trig.detail ? <span className="truncate font-mono text-code-xs">{trig.detail}</span> : null}
          </div>
        ) : null}
        {block.description ? (
          <p className="mt-2 text-sm text-muted-foreground">{block.description}</p>
        ) : null}
      </div>

      {block.change === 'update' && block.current_steps ? (
        <div className="grid grid-cols-2 divide-x divide-border">
          <div className="px-3 py-2">
            <div className="mb-1 text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Current
            </div>
            <ul className="divide-y divide-border">
              {block.current_steps.map((s, i) => (
                <li key={i}><WorkflowStepRowInner step={s} /></li>
              ))}
            </ul>
          </div>
          <div className="px-3 py-2">
            <div className="mb-1 text-label-xs font-semibold uppercase tracking-wide text-brand-ink">
              Proposed
            </div>
            <ul className="divide-y divide-border">
              {block.proposed_steps.map((s, i) => (
                <li key={i}><WorkflowStepRowInner step={s} /></li>
              ))}
            </ul>
          </div>
        </div>
      ) : (
        <div className="px-3 py-2">
          <div className="mb-1 text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Steps
          </div>
          <ul className="divide-y divide-border">
            {block.proposed_steps.map((s, i) => (
              <li key={i}><WorkflowStepRowInner step={s} /></li>
            ))}
          </ul>
        </div>
      )}

      {settled ? (
        <div className="border-t border-border px-3 py-2" data-testid="workflow-diff-settled">
          {/* Terminal state — release the CTA fill into an inert status (DESIGN_SYSTEM.md
              §7 button lifecycle): approval succeeded → success; rejection → neutral. */}
          <TerminalStatus
            label={phase === 'approved' ? '✓ Approved — workflow activated' : 'Rejected'}
            tone={phase === 'approved' ? 'success' : 'muted'}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
          {phase === 'error' && errMsg ? (
            <div className="rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-code-xs text-danger" role="alert">
              {errMsg}
            </div>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={fire('approve', block.approve_action_id)}
              disabled={inFlight}
              aria-busy={phase === 'approving'}
              className={clsx(
                // §1: approving a workflow *definition* is reversible (deletable; the
                // consequential send is re-gated at runtime by the embedded approval_gate),
                // so it's a routine CYAN action — not the magenta "irreversible decision".
                'inline-flex h-8 items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors',
                'hover:bg-primary/90 active:bg-primary/80',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-1',
                'disabled:cursor-not-allowed disabled:opacity-60 disabled:shadow-none',
              )}
            >
              {phase === 'approving' ? <ElicitSpinner /> : null}
              {phase === 'approving' ? 'Approving…' : 'Approve'}
            </button>
            <button
              type="button"
              onClick={fire('reject', block.reject_action_id)}
              disabled={inFlight}
              aria-busy={phase === 'rejecting'}
              className={clsx(
                'inline-flex h-8 items-center justify-center gap-1.5 rounded-md bg-transparent px-3 text-sm font-medium text-muted-foreground transition-colors',
                'hover:bg-surface-2 hover:text-foreground active:bg-surface-2/80',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
                'disabled:cursor-not-allowed disabled:opacity-60',
              )}
            >
              {phase === 'rejecting' ? <ElicitSpinner /> : null}
              {phase === 'rejecting' ? 'Rejecting…' : 'Reject'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function CardWorkflowRunView({
  block,
  onAction,
  source,
}: { block: CardWorkflowRunBlock } & CommonActionProps) {
  const terminal = TERMINAL_RUN_STATUS.has(block.status);
  const progress =
    block.steps_total && block.steps_total > 0
      ? Math.max(0, Math.min(1, (block.steps_completed ?? 0) / block.steps_total))
      : null;

  return (
    <div className="widget-card-workflow-run flex flex-col gap-2 overflow-hidden rounded-md border border-border bg-surface-1 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">{block.workflow_name}</div>
          <div className="truncate font-mono text-code-xs text-muted-foreground">
            run {block.run_id.slice(0, 8)}… · started {timeAgo(block.started_at)}
          </div>
        </div>
        <span
          className={clsx(
            'shrink-0 rounded-full px-2 py-0.5 text-label-xs font-semibold uppercase tracking-wide',
            RUN_STATUS_CLASS[block.status],
          )}
        >
          {block.status}
        </span>
      </div>

      {progress !== null ? (
        <div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
            <div
              className="h-full bg-brand transition-all"
              style={{ width: `${(progress * 100).toFixed(0)}%` }}
            />
          </div>
          <div className="mt-1 text-code-xs text-muted-foreground">
            {block.steps_completed ?? 0} / {block.steps_total} steps
            {block.current_step_id ? ` · running ${block.current_step_id}` : ''}
          </div>
        </div>
      ) : block.current_step_id ? (
        <div className="text-code-xs text-muted-foreground">Running step {block.current_step_id}</div>
      ) : null}

      <div className="flex items-center justify-between">
        <div className="text-code-xs text-muted-foreground">
          {typeof block.cost_usd_cents === 'number' ? formatCostCents(block.cost_usd_cents) : ''}
        </div>
        <div className="flex gap-2">
          {block.detail_href ? (
            <a
              href={safeHref(block.detail_href)}
              className="inline-flex h-7 items-center justify-center rounded-md bg-transparent px-2 text-xs font-medium text-muted-foreground hover:bg-surface-2"
            >
              Open
            </a>
          ) : null}
          {!terminal && block.cancel_action_id ? (
            <button
              type="button"
              onClick={() => void onAction({ actionId: block.cancel_action_id!, source })}
              className="inline-flex h-7 items-center justify-center rounded-md bg-transparent px-2 text-xs font-medium text-destructive hover:bg-destructive/10"
            >
              Cancel
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function CardWorkflowTemplateInstallView({
  block,
  onAction,
  source,
}: { block: CardWorkflowTemplateInstallBlock } & CommonActionProps) {
  // v2 stub — the slot exists so the marketplace work has somewhere to land;
  // v1 templates auto-install via the workspace provisioner (Phase 5).
  return (
    <div className="widget-card-workflow-template-install rounded-md border border-dashed border-border bg-surface-1 p-3">
      <div className="text-sm font-semibold text-foreground">{block.template_name}</div>
      <div className="font-mono text-code-xs text-muted-foreground">{block.template_id}</div>
      {block.description ? (
        <p className="mt-2 text-sm text-muted-foreground">{block.description}</p>
      ) : null}
      <div className="mt-3 text-code-xs text-muted-foreground">
        Workflow templates marketplace ships in v2; v1 templates auto-install on workspace creation.
      </div>
      <button
        type="button"
        disabled
        onClick={() => void onAction({ actionId: block.install_action_id, source })}
        className="mt-3 inline-flex h-7 cursor-not-allowed items-center justify-center rounded-md bg-transparent px-2 text-xs font-medium text-muted-foreground opacity-50"
      >
        Coming soon
      </button>
    </div>
  );
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

function formatCostCents(cents: number): string {
  if (cents === 0) return '$0.00';
  if (cents < 1) return '<$0.01';
  return `$${(cents / 100).toFixed(2)}`;
}

function timeAgo(ts: string): string {
  try {
    const ms = Date.now() - new Date(ts).getTime();
    if (ms < 0) return 'just now';
    if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
    if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
    if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
    return `${Math.round(ms / 86_400_000)}d ago`;
  } catch {
    return '—';
  }
}

export function CardConnectView({
  block,
  onAction,
  source,
}: { block: CardConnectBlock } & CommonActionProps) {
  // Phase 7 (Connector Plane, 2026-05-31) — lifecycle states. Defaults to 'idle' for legacy
  // widgets without the field set (back-compat — pre-Phase-7 cards still render as before).
  const state = block.state ?? 'idle';
  const isConnecting = state === 'connecting';
  const isConnected = state === 'connected';
  const isFailed = state === 'failed';
  // Visual mode shifts the surrounding tint so the operator sees status at a glance without
  // reading any text — green when connected, amber when in-flight, red when failed.
  const surfaceClass = isConnected
    ? 'border-success/40 bg-success/5'
    : isFailed
      ? 'border-danger/40 bg-danger/5'
      : isConnecting
        ? 'border-warning/40 bg-warning/5'
        : 'border-brand/30 bg-brand/5';
  const statusBadge = isConnected ? 'connected' : isConnecting ? 'connecting…' : isFailed ? 'failed' : null;
  // 'connected' is the terminal state — it releases the CTA fill and renders an inert
  // success status below, so it never appears as a button label here.
  const ctaLabel = isConnecting
    ? 'Connecting…'
    : isFailed
      ? `Retry ${block.cta.label}`
      : block.cta.label;
  return (
    <div className={`widget-card-connect flex flex-col gap-3 rounded-md border p-4 ${surfaceClass}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h4 className="text-sm font-semibold text-foreground">{block.displayName}</h4>
            <span className="rounded-sm bg-surface-2 px-1.5 py-0.5 text-label-xs uppercase tracking-wide text-muted-foreground">
              {ctaModeBadge[block.cta.mode]}
            </span>
            {statusBadge ? (
              <span
                className={`rounded-sm px-1.5 py-0.5 text-label-xs uppercase tracking-wide ${
                  isConnected
                    ? 'bg-success/15 text-success'
                    : isFailed
                      ? 'bg-danger/15 text-danger'
                      : 'bg-warning/15 text-warning'
                }`}
              >
                {statusBadge}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{block.reason}</p>
          {isFailed && block.failureReason ? (
            <p className="mt-1 text-sm text-danger">{block.failureReason}</p>
          ) : null}
        </div>
      </div>
      <div className="flex gap-2">
        {isConnected ? (
          <TerminalStatus label="✓ Connected" />
        ) : (
          <button
            type="button"
            disabled={isConnecting}
            onClick={() => void onAction({ actionId: block.cta.action_id, source })}
            className="inline-flex h-8 items-center justify-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-primary"
          >
            {ctaLabel}
          </button>
        )}
        {block.alt_cta && !isConnected ? (
          <button
            type="button"
            onClick={() => void onAction({ actionId: block.alt_cta!.action_id, source })}
            className="inline-flex h-8 items-center justify-center rounded-md bg-transparent px-3 text-sm font-medium text-muted-foreground hover:bg-surface-2"
          >
            {block.alt_cta.label}
          </button>
        ) : null}
      </div>
    </div>
  );
}
