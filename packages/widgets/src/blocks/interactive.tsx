// WS-CONNECTORS-MARKETPLACE — interactive blocks (button / button_group / select / input / confirm_action).
//
// Interactive blocks fire actions. The renderer wires `onAction(actionId,
// context)` per the contract in types.ts:ActionHandler. Per the D64 security
// model, action callbacks resolve to the connector directly — NOT the agent.
// The chat surface posts to /v1/connections/:connId/actions/:action_id.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { clsx } from 'clsx';
import type {
  ButtonBlock,
  ButtonGroupBlock,
  SelectBlock,
  InputBlock,
  ConfirmActionBlock,
  ActionHandler,
  ActionContext,
  BlockKitDoc,
} from '../types';

const variantClasses: Record<NonNullable<ButtonBlock['variant']>, string> = {
  default: 'bg-surface-2 text-foreground hover:bg-surface-3 border border-border',
  // §1: routine/reversible primary actions are CYAN (--brand/--primary), not teal
  // --signature (the "rare brand-moment" token). Magenta is reserved for irreversible
  // approval gates (see CardApprovalBlock consequence-driven coloring in cards.tsx).
  primary: 'bg-primary text-primary-foreground hover:bg-primary/90',
  destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive/90',
  ghost: 'bg-transparent text-foreground hover:bg-surface-2',
};

interface CommonActionProps {
  onAction: ActionHandler;
  source: BlockKitDoc['source'];
  /** Two-way binding Phase 1 — fired per edit with (field, value) so the app can stream the
   *  operator's in-progress input to the widget-draft endpoint. Optional; capture is off if absent. */
  onFieldChange?: (field: string, value: unknown) => void;
}

// ── Button ─────────────────────────────────────────────────────────────────

export function ButtonBlockView({
  block,
  onAction,
  source,
}: { block: ButtonBlock } & CommonActionProps) {
  const [showConfirm, setShowConfirm] = useState(false);

  const fire = () => {
    void onAction({ actionId: block.action_id, source });
  };

  const handleClick = () => {
    if (block.confirm) setShowConfirm(true);
    else fire();
  };

  return (
    <>
      <button
        type="button"
        disabled={block.disabled}
        onClick={handleClick}
        className={clsx(
          'widget-button inline-flex h-8 items-center justify-center rounded-md px-3 text-sm font-medium transition-colors',
          'disabled:opacity-50 disabled:pointer-events-none',
          variantClasses[block.variant ?? 'default'],
        )}
      >
        {block.label}
      </button>
      {showConfirm && block.confirm ? (
        <ConfirmDialog
          title={block.confirm.title}
          message={block.confirm.message}
          confirmLabel={block.confirm.confirmLabel}
          onConfirm={() => {
            setShowConfirm(false);
            fire();
          }}
          onCancel={() => setShowConfirm(false)}
        />
      ) : null}
    </>
  );
}

// ── ButtonGroup ────────────────────────────────────────────────────────────

export function ButtonGroupBlockView({
  block,
  onAction,
  source,
}: { block: ButtonGroupBlock } & CommonActionProps) {
  return (
    <div className="widget-button-group flex flex-wrap gap-2">
      {block.buttons.map((b, i) => (
        <ButtonBlockView
          key={`${b.action_id}-${i}`}
          block={{ ...b, type: 'button' }}
          onAction={onAction}
          source={source}
        />
      ))}
    </div>
  );
}

// ── Select ─────────────────────────────────────────────────────────────────

export function SelectBlockView({
  block,
  onAction,
  source,
  onFieldChange,
}: { block: SelectBlock } & CommonActionProps) {
  const [value, setValue] = useState(block.default ?? block.options[0]?.value ?? '');
  return (
    <label className="widget-select flex flex-col gap-1 text-xs">
      <span className="text-muted-foreground">{block.label}</span>
      <select
        className="h-8 rounded-md border border-border bg-surface-2 px-2 text-sm text-foreground"
        value={value}
        onChange={(e) => {
          const next = e.target.value;
          setValue(next);
          onFieldChange?.(block.action_id, next);
          void onAction({ actionId: block.action_id, value: next, source });
        }}
      >
        {block.options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  );
}

// ── Input ──────────────────────────────────────────────────────────────────

export function InputBlockView({
  block,
  onAction,
  source,
  onFieldChange,
}: { block: InputBlock } & CommonActionProps) {
  const [value, setValue] = useState(block.default ?? '');

  const change = (next: string) => {
    setValue(next);
    onFieldChange?.(block.action_id, next); // stream the in-progress value to the widget draft
  };

  const onSubmit = () => {
    void onAction({ actionId: block.action_id, value, source });
  };

  // The block is "submit on Enter" for single-line; multiline submits via
  // cmd/ctrl+Enter (a separate button_group is the documented pattern for
  // explicit submit). Split-branch by multiline because the prop shapes of
  // <input> and <textarea> don't intersect cleanly under a dynamic tag name.
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.key !== 'Enter') return;
    if (block.multiline && !(e.metaKey || e.ctrlKey)) return;
    onSubmit();
  };
  const inputClass = clsx(
    'rounded-md border border-border bg-surface-2 px-2 py-1.5 text-sm text-foreground',
    'placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-brand',
  );

  return (
    <label className="widget-input flex flex-col gap-1 text-xs">
      <span className="text-muted-foreground">
        {block.label}
        {block.required ? <span className="text-destructive ml-0.5">*</span> : null}
      </span>
      {block.multiline ? (
        <textarea
          rows={3}
          value={value}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={block.placeholder}
          required={block.required}
          className={inputClass}
        />
      ) : (
        <input
          type="text"
          value={value}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={block.placeholder}
          required={block.required}
          pattern={block.pattern}
          className={inputClass}
        />
      )}
    </label>
  );
}

// ── ConfirmAction ──────────────────────────────────────────────────────────

export function ConfirmActionBlockView({
  block,
  onAction,
  source,
}: { block: ConfirmActionBlock } & CommonActionProps) {
  const [showConfirm, setShowConfirm] = useState(false);
  const variant = block.variant ?? 'default';
  return (
    <>
      <button
        type="button"
        onClick={() => setShowConfirm(true)}
        className={clsx(
          'widget-confirm-action inline-flex h-8 items-center justify-center rounded-md px-3 text-sm font-medium',
          variant === 'destructive'
            ? variantClasses.destructive
            : variantClasses.primary,
        )}
      >
        {block.label}
      </button>
      {showConfirm ? (
        <ConfirmDialog
          title={block.label}
          message={block.message}
          confirmLabel={block.label}
          variant={variant}
          onConfirm={() => {
            setShowConfirm(false);
            void onAction({ actionId: block.action_id, source });
          }}
          onCancel={() => setShowConfirm(false)}
        />
      ) : null}
    </>
  );
}

// ── Internal ConfirmDialog ─────────────────────────────────────────────────
// Inline modal — kept here because no other primitive in @nomik/ui covers the
// exact shape (Radix Dialog is too heavy for a one-shot confirm).

interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel: string;
  variant?: 'default' | 'destructive';
  onConfirm: () => void;
  onCancel: () => void;
}

function ConfirmDialog({
  title,
  message,
  confirmLabel,
  variant = 'default',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const messageId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);

  // Keyboard: Escape dismisses (modal convention), and we move focus into the dialog on open so
  // the Escape listener + Tab cycle land on the dialog, not whatever was focused behind it. A
  // document-level keydown is used so Escape works no matter where focus sits inside the modal.
  useEffect(() => {
    confirmRef.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/40"
      onClick={onCancel}
    >
      <div
        className="max-w-sm rounded-lg border border-border bg-surface-1 p-4 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <h4 id={titleId} className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
        <p id={messageId} className="mb-4 text-sm text-muted-foreground">{message}</p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className={clsx('h-8 rounded-md px-3 text-sm font-medium', variantClasses.ghost)}
          >
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="button"
            onClick={onConfirm}
            className={clsx(
              'h-8 rounded-md px-3 text-sm font-medium',
              variant === 'destructive' ? variantClasses.destructive : variantClasses.primary,
            )}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// Re-export the context shape for consumers who need to type their handler.
export type { ActionContext };
