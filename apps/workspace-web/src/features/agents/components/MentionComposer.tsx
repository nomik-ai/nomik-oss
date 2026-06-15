import { useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { Send, Smile, AtSign, Paperclip, X, FileWarning, Pencil, Lock } from 'lucide-react'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  Button, cn, Textarea, Spinner, Icon,
} from '@nomik/ui'
import { sliceGraphemes } from '@nomik/text'
import { toast } from 'sonner'
import { useFsProvider } from '@/shared/lib/fs-provider'
import { getOperatorId } from '@/features/auth/operator'
import { useDraft } from '../hooks/useDraft'
import { ScopePicker } from './ScopePicker'
import { chipLabel, type ScopeTarget } from '../lib/messageAudience'
import type { MessageAudience } from '../types'

export interface MentionCandidate {
  id: string
  label: string // alias or short id (what gets inserted after @)
}

// A file attached to the message-in-progress. On send, ready paths are appended to the content as
// /workspace/… lines, which the chat auto-renders as FileCards (no message-schema change).
interface Attachment { id: string; name: string; path?: string; uploading?: boolean; error?: boolean }

interface MentionComposerProps {
  candidates: MentionCandidate[]
  // MESSAGE-CORRECTION-SPEC — `opts.correctsId` is set when this send is a correction of a prior
  // message (the composer is in correction mode). Optional → existing callers (ThreadPanel) are
  // unaffected; they just never pass it.
  // next-UX P1 (scoped messages, frame 08) — `opts.audience` is the operator's scoping REQUEST
  // ({mode:'scoped', visibleTo, reason:'user-requested'}); absent ⇒ channel-wide. The server
  // clamps it (clampAudience) before stamping — this is a request, not the security boundary.
  onSend: (content: string, opts?: { correctsId?: string; audience?: MessageAudience }) => void
  // next-UX P1 (frame 08 surface 4) — the audience picker's selectable parties (the channel's
  // OTHER members; the author is always implicitly included). Absent ⇒ no scope chip renders
  // (thread replies inherit the root's audience server-side, so ThreadPanel never passes this).
  scopeTargets?: ScopeTarget[]
  disabled?: boolean
  sending?: boolean
  placeholder?: string
  // Persistence scope for the draft: a channelId, or `${channelId}:t:${rootId}` for a thread reply.
  // The unsent text is kept per-scope so it survives refresh and follows the operator across devices.
  scopeKey: string
  // Changes whenever the open channel changes → moves focus into the input.
  focusKey?: string
  // React 19 ref-as-prop. Parent passes a ref to a `MentionComposerHandle`
  // (typed below); we expose `focus()` via `useImperativeHandle`. This
  // replaces the prior `inputRef` prop that forwarded the raw textarea DOM
  // node — the new shape is Compiler-friendly (no prop mutation) AND gives
  // callers a typed handle they can extend with more methods later.
  ref?: Ref<MentionComposerHandle>
  // Optional content in the action row, left of the Send button (e.g. the thread "Also send to
  // #channel" checkbox). Kept generic so this shared composer carries no thread-specific concerns.
  trailing?: ReactNode
  // view-transition-name for the composer shell. Must be unique among every composer mounted at
  // once — the channel composer and an open thread's composer coexist in the live DOM, and two
  // elements sharing a name aborts the transition (InvalidStateError). Defaults to the channel one.
  transitionName?: string
  // Render mode — adjusts horizontal margins. The thread pane is narrower
  // than the main feed; the default 14px feels tight against the thread
  // walls. `compact` bumps to 20px so the composer reads as a clearly
  // floated object inside the thread (matches the feed's perceived inset
  // proportionally).
  inset?: 'default' | 'compact'
  // Optional content rendered INSIDE the composer's rounded card, above the textarea, separated
  // by a divider. Used by ChannelView to stack the in-channel ApprovalDock onto the composer so
  // approvals read as part of the same visual surface rather than a floating bar above it.
  // Renders nothing when undefined — composer width/height unchanged when there's nothing pending.
  topSlot?: ReactNode
  // MESSAGE-CORRECTION-SPEC — the operator's last own, non-pending message in this channel. When
  // present, pressing ↑ on an empty composer enters correction mode targeting it (Slack-style).
  // Undefined → ↑ is a no-op (e.g. the thread composer, which doesn't wire correction in v1).
  lastOwnMessage?: { id: string; content: string }
}

// Imperative methods the parent can call on the composer. `startCorrection` lets the per-message
// hover "Correct" action (in MessageRow) drive the composer into correction mode for any own message.
export interface MentionComposerHandle {
  focus(): void
  startCorrection(target: { id: string; content: string }): void
}

const EMOJIS = ['👍', '🎉', '✅', '❤️', '👀', '😄', '🙏', '🔥', '🚀', '😅', '🤔', '💡']

// `shouldFocusComposer` was here; moved to `mentionComposerUtils.ts` so this
// file exports components only (Fast Refresh stays granular — no full-tree
// reload when the predicate edits).

// localStorage flag for the one-time first-scoped-send confirm (frame 08: the
// accidental-private footgun gets a single explainer, then the banner + undo carry it).
const SCOPED_ACK_KEY = 'nomik-scoped-send-ack'
const SCOPED_UNDO_MS = 8_000

export function MentionComposer({ candidates, onSend, disabled, sending, placeholder, scopeKey, focusKey, ref: handleRef, trailing, transitionName = 'composer', inset = 'default', topSlot, lastOwnMessage, scopeTargets }: MentionComposerProps) {
  // next-UX P1 (frame 08) — audience state. null = Everyone (the default, NEVER sticky);
  // a Set = scoped to you (+the set). Scoped drafts persist under an audience-QUALIFIED key —
  // never the plain channel key (the shared-device leak the spec calls out) — so narrowing
  // migrates the in-progress text between the two stores.
  const [scopeSel, setScopeSel] = useState<ReadonlySet<string> | null>(null)
  const plainDraft = useDraft(scopeKey)
  const scopedDraft = useDraft(`${scopeKey}:scoped`)
  const activeDraft = scopeSel === null ? plainDraft : scopedDraft
  const { value, setValue, clear } = activeDraft
  const setScope = (next: ReadonlySet<string> | null) => {
    if ((next === null) !== (scopeSel === null)) {
      // Crossing the everyone↔scoped boundary: carry the text into the other store.
      if (next !== null) { scopedDraft.setValue(plainDraft.value); plainDraft.clear() }
      else { plainDraft.setValue(scopedDraft.value); scopedDraft.clear() }
    }
    setScopeSel(next)
  }
  // Never sticky — a channel/thread switch resets the audience to Everyone.
  useEffect(() => { setScopeSel(null) }, [focusKey])
  const [menuOpen, setMenuOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const [emojiOpen, setEmojiOpen] = useState(false)
  // MESSAGE-CORRECTION-SPEC — correction-mode target. ISOLATED local state (NOT the shared `useDraft`
  // store): the draft store syncs to localStorage + the server, so the *target id* must not live
  // there. The composed *text* still rides the normal draft `value` (it IS a real message body).
  const [correcting, setCorrecting] = useState<{ id: string; preview: string } | null>(null)
  const ref = useRef<HTMLTextAreaElement>(null)

  // Enter correction mode for `target`: stamp the isolated target, prefill the composer with the
  // original text to edit, and focus. Shared by the ↑ key (last own message) and the per-message
  // hover "Correct" action (any own message, via the imperative handle).
  const startCorrection = (target: { id: string; content: string }) => {
    setCorrecting({ id: target.id, preview: sliceGraphemes(target.content.replace(/\s+/g, ' ').trim(), 80) })
    setValue(target.content)
    setMenuOpen(false)
    requestAnimationFrame(() => ref.current?.focus())
  }
  // Leave correction mode without sending: drop the target AND the prefilled text (the text only
  // existed because we were correcting). Mirrors a fresh empty composer.
  const cancelCorrection = () => { setCorrecting(null); clear() }
  // Expose the imperative handle to the parent. Same DOM node as the internal
  // ref — declared via useImperativeHandle so React Compiler can prove ref
  // semantics statically (the previous `inputRef.current = node` prop mutation
  // triggered a Compiler false-positive that skipped optimizing this file).
  useImperativeHandle(handleRef, () => ({
    focus: () => ref.current?.focus(),
    startCorrection,
  }), [])

  // File sharing: upload from computer (paperclip / drag-drop) → shared workspace → chip → path on send.
  const provider = useFsProvider()
  const canUpload = !!provider.upload
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [dragOver, setDragOver] = useState(false)
  const uploading = attachments.some((a) => a.uploading)

  const uploadFiles = async (files: FileList | File[]) => {
    if (!provider.upload) return
    for (const f of Array.from(files)) {
      const id = crypto.randomUUID()
      setAttachments((s) => [...s, { id, name: f.name, uploading: true }])
      try {
        const r = await provider.upload(f)
        setAttachments((s) => s.map((a) => (a.id === id ? { ...a, uploading: false, path: r.path } : a)))
      } catch {
        setAttachments((s) => s.map((a) => (a.id === id ? { ...a, uploading: false, error: true } : a)))
      }
    }
  }
  const removeAttachment = (id: string) => setAttachments((s) => s.filter((a) => a.id !== id))

  // Auto-focus on mount and whenever the open channel/thread changes. Place the caret at the END so a
  // restored draft can be resumed typing immediately. Runs on scope change only (not per keystroke),
  // so it never fights the caret while you're editing mid-text.
  useEffect(() => {
    if (disabled) return
    const el = ref.current
    if (!el) return
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
  }, [focusKey, disabled])

  // Auto-grow the textarea to fit its content (up to the CSS max-height, then it scrolls).
  // Modern browsers handle this via the `field-sizing: content` CSS property
  // (added below as an arbitrary class); the JS path is a fallback for
  // browsers without that support — currently Firefox (bug 1977177) and
  // older Safari. Skip the JS write when CSS is doing the work so we don't
  // shadow it with stale heights.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content')) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [value])

  // Current "@token" being typed immediately before the caret.
  const token = useMemo(() => {
    const el = ref.current
    const caret = el ? el.selectionStart : value.length
    const upto = value.slice(0, caret)
    const m = upto.match(/(^|\s)@([A-Za-z0-9._-]*)$/)
    return m ? m[2] : null
  }, [value])

  const filtered = useMemo(() => {
    if (token === null) return []
    const t = token.toLowerCase()
    return candidates.filter((c) => c.label.toLowerCase().includes(t) || c.id.toLowerCase().startsWith(t)).slice(0, 6)
  }, [token, candidates])

  const showMenu = menuOpen && token !== null && filtered.length > 0

  const insertMention = (c: MentionCandidate) => {
    const el = ref.current
    const caret = el ? el.selectionStart : value.length
    const upto = value.slice(0, caret)
    const after = value.slice(caret)
    const replaced = upto.replace(/@([A-Za-z0-9._-]*)$/, `@${c.label} `)
    setValue(replaced + after)
    setMenuOpen(false)
    requestAnimationFrame(() => {
      el?.focus()
      const pos = replaced.length
      el?.setSelectionRange(pos, pos)
    })
  }

  // Insert arbitrary text at the caret (emoji / "@"); keeps focus and caret position.
  const insertAtCaret = (text: string, openMenu = false) => {
    const el = ref.current
    const caret = el ? el.selectionStart : value.length
    const next = value.slice(0, caret) + text + value.slice(caret)
    setValue(next)
    if (openMenu) setMenuOpen(true)
    requestAnimationFrame(() => {
      el?.focus()
      const pos = caret + text.length
      el?.setSelectionRange(pos, pos)
    })
  }

  // next-UX P1 (frame 08) — first-scoped-send confirm + the 8s undo window. A scoped send is
  // QUEUED for SCOPED_UNDO_MS with a toast (Undo restores the draft + scope; Send now flushes);
  // unmount flushes a pending send so navigating away never silently drops it.
  const [confirmPayload, setConfirmPayload] = useState<{ content: string; audience: MessageAudience } | null>(null)
  const pendingScopedRef = useRef<{ timer: ReturnType<typeof setTimeout>; fire: () => void } | null>(null)
  useEffect(() => () => {
    if (pendingScopedRef.current) {
      clearTimeout(pendingScopedRef.current.timer)
      pendingScopedRef.current.fire()
    }
  }, [])

  const resetAfterSubmit = () => {
    clear()
    setCorrecting(null)
    setAttachments([])
    setMenuOpen(false)
    setEmojiOpen(false)
    setScopeSel(null) // audience never survives a compose session
  }

  const queueScopedSend = (content: string, audience: MessageAudience) => {
    const correctsId = correcting?.id
    let fired = false
    const fire = () => {
      if (fired) return
      fired = true
      pendingScopedRef.current = null
      onSend(content, { ...(correctsId ? { correctsId } : {}), audience })
    }
    const timer = setTimeout(fire, SCOPED_UNDO_MS)
    pendingScopedRef.current = { timer, fire }
    const sel = scopeSel
    toast(`Sending privately — ${chipLabel(sel, scopeTargets ?? [])}`, {
      duration: SCOPED_UNDO_MS,
      action: {
        label: 'Undo',
        onClick: () => {
          if (fired) return
          fired = true
          clearTimeout(timer)
          pendingScopedRef.current = null
          // Restore the compose session exactly: scope + the audience-qualified draft.
          setScopeSel(sel)
          scopedDraft.setValue(content)
        },
      },
    })
    resetAfterSubmit()
  }

  const submit = () => {
    const text = value.trim()
    const paths = attachments.filter((a) => a.path).map((a) => a.path as string)
    if ((!text && paths.length === 0) || disabled || sending || uploading) return
    const content = [text, ...paths].filter(Boolean).join('\n\n')
    if (scopeSel !== null) {
      const audience: MessageAudience = {
        mode: 'scoped',
        visibleTo: [getOperatorId(), ...scopeSel],
        reason: 'user-requested',
      }
      if (typeof localStorage !== 'undefined' && !localStorage.getItem(SCOPED_ACK_KEY)) {
        setConfirmPayload({ content, audience }) // first ever scoped send → one-time confirm
        return
      }
      queueScopedSend(content, audience)
      return
    }
    // MESSAGE-CORRECTION-SPEC — in correction mode, tag the send with the target id; the server links
    // the two and treats it as a silent clarification (no dispatch). Then exit correction mode.
    onSend(content, correcting ? { correctsId: correcting.id } : undefined)
    resetAfterSubmit()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (showMenu) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((h) => (h + 1) % filtered.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((h) => (h - 1 + filtered.length) % filtered.length); return }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); insertMention(filtered[Math.min(highlight, filtered.length - 1)]); return }
      if (e.key === 'Escape') { e.preventDefault(); setMenuOpen(false); return }
    }
    // MESSAGE-CORRECTION-SPEC — ↑ on an EMPTY composer (caret at start, @-menu closed) enters
    // correction mode for your last own message (Slack convention). Guarded to empty + caret-0 so it
    // never hijacks ↑ while the operator is moving through a multi-line draft.
    if (!showMenu && e.key === 'ArrowUp' && !correcting && value.trim() === '' && ref.current?.selectionStart === 0 && lastOwnMessage) {
      e.preventDefault()
      startCorrection(lastOwnMessage)
      return
    }
    // Esc leaves correction mode (when the @-menu isn't the thing being dismissed).
    if (!showMenu && e.key === 'Escape' && correcting) {
      e.preventDefault()
      cancelCorrection()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }

  const canSend = (!!value.trim() || attachments.some((a) => !!a.path)) && !uploading

  return (
    // T5 SPACING_AND_LAYOUT_SPEC.md §8: composer wrapper "floats" inside the
    // panel's bottom edge — margin 0/14/14 (no top — the feed's last message
    // provides the gap above). 14px sides (vs feed's 17px) make the composer
    // read as a distinct inset object; the feed scrolls "behind" its conceptual
    // plane. max-w-3xl keeps it readable on ultrawide displays.
    //
    // Width MUST be calc(100% − 2×margin) so the wrap respects its horizontal
    // margins. Plain w-full + mx-N overflows the parent (CSS resolves
    // width=100% first, leaving no room for margins → wrap touches both
    // walls of a narrow panel like the thread pane).
    //
    // inset="compact" bumps to 20px sides for narrow surfaces (thread pane).
    <div
      className={cn(
        'mb-[14px] relative max-w-3xl self-center',
        inset === 'compact' ? 'mx-[20px] w-[calc(100%-40px)]' : 'mx-[14px] w-[calc(100%-28px)]',
      )}
      style={{ viewTransitionName: transitionName }}
    >
      {showMenu && (
        <div className="absolute bottom-full left-0 mb-1 w-64 rounded-sm border bg-popover shadow-md overflow-hidden z-dropdown">
          {filtered.map((c, i) => (
            <button
              key={c.id}
              onMouseDown={(e) => { e.preventDefault(); insertMention(c) }}
              className={cn('w-full text-left px-3 py-1.5 text-base flex items-center gap-2 transition-colors', i === highlight ? 'nav-pill-active' : 'hover:bg-accent')}
            >
              <span className="font-mono text-brand-ink">@{c.label}</span>
              {c.label !== c.id.slice(0, 8) && <span className="text-xs text-muted-foreground truncate">{c.id.slice(0, 8)}</span>}
            </button>
          ))}
        </div>
      )}

      {/* Opaque input surface — spec §8 geometry: padding 10/11, bg --fill-1
          wash composited over canvas (so the card stays SOLID even though the
          surrounding bar is transparent), border 1px --border, radius lg (12px).
          The action row below the textarea inherits the 11px gap discipline. */}
      <div
        className={cn('rounded-lg border shadow-sm overflow-hidden transition focus-within:ring-1 focus-within:ring-ring', dragOver ? 'border-ring ring-1 ring-ring' : 'border-input/70 focus-within:border-ring')}
        style={{ background: 'linear-gradient(var(--color-composer), var(--color-composer)), var(--background)' }}
        onDragOver={canUpload ? (e) => { e.preventDefault(); setDragOver(true) } : undefined}
        onDragLeave={() => setDragOver(false)}
        onDrop={canUpload ? (e) => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files?.length) uploadFiles(e.dataTransfer.files) } : undefined}
      >
        {/* topSlot — rendered inside the composer card, no divider against the textarea, so the
            two read as ONE continuous surface that's just taller. The slot supplies its own
            tint (e.g. ApprovalDock variant=embedded uses `bg-signature/5`) so the visual
            boundary comes from background contrast, not a stroke. Caller renders nothing
            when empty → composer height unchanged. */}
        {topSlot}
        {/* next-UX P1 (frame 08) — the narrowed-audience banner: structural (rail + lock + prose),
            never color-alone. Persistent while scoped so the accidental-private footgun stays visible. */}
        {scopeSel !== null && (
          <div className="flex items-center gap-2 border-l-2 border-info px-[11px] pt-2 text-label-xs text-muted-foreground">
            <Icon icon={Lock} size="xs" className="shrink-0 text-info" />
            <span className="truncate">
              Private — visible to {chipLabel(scopeSel, scopeTargets ?? []).toLowerCase()}; everyone else sees a collapsed placeholder.
            </span>
            <Button
              type="button" variant="ghost" size="icon-xs"
              onClick={() => setScope(null)}
              aria-label="Send to everyone instead"
              className="ml-auto h-4 w-4 shrink-0 text-muted-foreground hover:text-foreground"
            ><Icon icon={X} size="xs" /></Button>
          </div>
        )}
        {/* MESSAGE-CORRECTION-SPEC — correction-mode banner: shows which message is being corrected,
            with an ✕ to cancel. Reuses muted tokens (no hex / no brand color → clear of the T5 gates). */}
        {correcting && (
          <div className="flex items-center gap-2 px-[11px] pt-2 text-label-xs text-muted-foreground">
            <Icon icon={Pencil} size="xs" className="shrink-0" />
            <span className="shrink-0">Correcting:</span>
            <span className="truncate italic">“{correcting.preview}”</span>
            <Button
              type="button" variant="ghost" size="icon-xs"
              onClick={cancelCorrection}
              aria-label="Cancel correction"
              className="ml-auto h-4 w-4 shrink-0 text-muted-foreground hover:text-foreground"
            ><Icon icon={X} size="xs" /></Button>
          </div>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-2 pt-2">
            {attachments.map((a) => (
              <span key={a.id} className={cn('inline-flex items-center gap-1 rounded-sm border px-2 py-1 text-xs', a.error ? 'border-destructive/40 text-destructive' : 'border-border bg-muted/40')}>
                {a.uploading ? <Spinner size="xs" /> : a.error ? <Icon icon={FileWarning} size="xs" /> : <Icon icon={Paperclip} size="xs" className="text-muted-foreground" />}
                <span className="max-w-[160px] truncate">{a.name}</span>
                <Button
                  type="button" variant="ghost" size="icon-xs"
                  onClick={() => removeAttachment(a.id)}
                  aria-label={`Remove ${a.name}`}
                  className="h-4 w-4 text-muted-foreground hover:text-foreground"
                ><Icon icon={X} size="xs" /></Button>
              </span>
            ))}
          </div>
        )}
        <Textarea
          ref={ref}
          value={value}
          onChange={(e) => { setValue(e.target.value); setMenuOpen(true); setHighlight(0) }}
          onKeyDown={onKeyDown}
          // Close the @-menu when the composer loses focus (click outside, Tab away). Menu-item
          // clicks use onMouseDown + preventDefault so they don't blur the textarea — safe to
          // dismiss here without racing the selection.
          onBlur={() => { setMenuOpen(false); setEmojiOpen(false) }}
          disabled={disabled}
          placeholder={placeholder ?? 'Message… use @ to address an agent'}
          rows={1}
          // T5 SPACING_AND_LAYOUT_SPEC.md §8: composer surface padding 10V/11H.
          // The textarea applies it from inside (py-[10px] px-[11px]) so the
          // action-row sibling below picks up the same horizontal anchor and
          // total surface padding sums to spec.
          className="resize-none min-h-[44px] max-h-44 overflow-y-auto border-0 rounded-none bg-transparent py-[10px] px-[11px] text-base leading-[1.55] focus-visible:ring-0 focus-visible:ring-offset-0 [field-sizing:content]"
        />

        {/* Action row — spec §8 keeps 11H anchor; 8V is tight enough that the
            textarea + action row + 1px divider still fit within ~58px composer
            height, matching the floating-pill silhouette in the blueprint. */}
        <div className="flex items-center gap-1 px-[11px] py-2 border-t border-border">
          <div className="relative">
            <Button
              variant="ghost" size="icon"
              className={cn('h-8 w-8 text-muted-foreground hover:text-foreground', emojiOpen && 'text-foreground bg-accent')}
              aria-label="Add emoji"
              onMouseDown={(e) => { e.preventDefault(); setEmojiOpen((o) => !o) }}
            >
              <Icon icon={Smile} />
            </Button>
            {emojiOpen && (
              <div className="absolute bottom-full left-0 mb-1 grid grid-cols-6 gap-0.5 rounded-sm border bg-popover p-1 shadow-md z-dropdown">
                {EMOJIS.map((e) => (
                  <button
                    key={e}
                    onMouseDown={(ev) => { ev.preventDefault(); insertAtCaret(e); setEmojiOpen(false) }}
                    className="h-7 w-7 rounded-sm hover:bg-accent text-base leading-none"
                  >
                    {e}
                  </button>
                ))}
              </div>
            )}
          </div>

          <Button
            variant="ghost" size="icon"
            className="h-8 w-8 text-muted-foreground hover:text-foreground"
            aria-label="Mention someone"
            onMouseDown={(e) => { e.preventDefault(); insertAtCaret('@', true) }}
          >
            <Icon icon={AtSign} />
          </Button>

          {/* Hidden file picker triggered programmatically by the attach button.
              No visual surface, so Input primitive doesn't apply. */}
          {/* eslint-disable-next-line no-restricted-syntax */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => { if (e.target.files?.length) uploadFiles(e.target.files); e.target.value = '' }}
          />
          <Button
            variant="ghost" size="icon"
            className="h-8 w-8 text-muted-foreground hover:text-foreground"
            aria-label="Attach files"
            title={canUpload ? 'Attach files (or drag & drop)' : 'Uploads unavailable'}
            disabled={disabled || !canUpload}
            onMouseDown={(e) => { e.preventDefault(); fileInputRef.current?.click() }}
          >
            <Icon icon={Paperclip} />
          </Button>

          {/* next-UX P1 (frame 08) — the always-present audience chip (🌐 Everyone / 🔒 …).
              Rendered only where a scope makes sense (channel composer passes scopeTargets;
              thread replies inherit the root's audience server-side). */}
          {scopeTargets && (
            <ScopePicker targets={scopeTargets} selected={scopeSel} onChange={setScope} disabled={disabled} />
          )}

          <div className="flex-1" />

          {trailing}

          {/* T5 Send button — SPACING_AND_LAYOUT_SPEC.md §8 exact:
              cyan fill + dark text + 9px radius + padding 8/16 (size="send")
              + cyan glow + inset top white .4 bevel. Half of the "two glows
              max per viewport" pair (other = magenta ApprovalCard Approve).
              Ghost (no glow) when there's nothing to send so the glow never
              fires without intent. */}
          <Button
            size={canSend ? 'send' : 'icon-sm'}
            variant={canSend ? 'brand-glow' : 'ghost'}
            className={cn('transition-colors', !canSend && 'text-muted-foreground')}
            onClick={submit}
            disabled={disabled || sending || !canSend}
            // The Send verb names the audience when narrowed (frame 08: "Send to Carol").
            aria-label={scopeSel !== null ? `Send privately — ${chipLabel(scopeSel, scopeTargets ?? [])}` : 'Send message'}
            title={scopeSel !== null ? `Visible to ${chipLabel(scopeSel, scopeTargets ?? []).toLowerCase()} only` : undefined}
          >
            <Icon icon={scopeSel !== null ? Lock : Send} />
            {canSend && <span>{scopeSel !== null ? 'Send privately' : 'Send'}</span>}
          </Button>
        </div>
      </div>

      {/* next-UX P1 (frame 08) — one-time first-scoped-send confirm. After acknowledging,
          the persistent banner + the 8s undo toast carry the guard. */}
      <AlertDialog open={confirmPayload !== null} onOpenChange={(open) => { if (!open) setConfirmPayload(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send a private message?</AlertDialogTitle>
            <AlertDialogDescription>
              Only the people and agents you picked will see this message. Everyone else in the
              channel sees a collapsed “private message” placeholder instead. You’ll have 8 seconds
              to undo after sending. This explainer shows only once.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                localStorage.setItem(SCOPED_ACK_KEY, '1')
                const p = confirmPayload
                setConfirmPayload(null)
                if (p) queueScopedSend(p.content, p.audience)
              }}
            >
              Send privately
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
