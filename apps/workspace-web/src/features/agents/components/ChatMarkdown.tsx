import { memo, useMemo, useRef, type ReactNode } from 'react'
import Markdown from 'markdown-to-jsx'
import { cn } from '@nomik/ui'
import { CodeBlock } from './CodeBlock'
import { applyChatLineBreaks } from './chatLineBreaks'
import { FileCard } from '@/features/workspace/components/FileCard'
import { linkifyWorkspacePaths, parseWsParam, type WsTarget } from '@/shared/lib/workspacePath'

interface ChatMarkdownProps {
  children: string
  className?: string
  // The message's authoritative, server-resolved mentions (MENTIONS-PROTOCOL D-MEN-1). When present
  // the renderer draws pills from THIS (id + current label) instead of guessing names from the body —
  // deterministic, multi-word-safe, and rename-safe (the pill shows the current label, not the typed
  // text). `label` is the current display name; `alias` is what may appear after @ in the body.
  mentions?: { id: string; label: string; alias?: string }[]
  // Fallback only: token (without @) -> agentId, for surfaces without a mentions array (trace
  // narration) or a free-text @ the server didn't resolve. Returns null if it names no known agent.
  resolveMention?: (token: string) => string | null
  onMentionClick?: (agentId: string) => void
  // token (without #) -> channelId, or null if it doesn't name a known channel
  resolveChannel?: (token: string) => string | null
  onChannelClick?: (channelId: string) => void
  // The message author — owner of any /workspace/agent/... path it mentions (for FileCard linkify).
  fromAgentId?: string | null
  // Opens a workspace file in the IDE panel. When set, bare workspace paths become clickable FileCards.
  onFileOpen?: (target: WsTarget) => void
}

// Renders message bodies as markdown. Raw HTML parsing is disabled (agent content is untrusted).
// @mentions / #channels that resolve become brand-tinted pills; links use --link; inline code is
// neutral on the deepest surface; fenced code is highlighted (```mermaid / ```status / ```card dispatch).
export function ChatMarkdown({
  children, className, mentions, resolveMention, onMentionClick, resolveChannel, onChannelClick,
  fromAgentId, onFileOpen,
}: ChatMarkdownProps) {
  // Click handlers via ref so the memoized markdown tree always calls the latest ones without having
  // to re-parse when their identity changes.
  const clickRef = useRef({ onMentionClick, onChannelClick, onFileOpen })
  clickRef.current = { onMentionClick, onChannelClick, onFileOpen }

  // One pass over the raw text turns @name / #name into links with a custom scheme, but only when
  // they resolve to a real agent/channel. Match when the sigil isn't part of a word/email (preceded
  // by start-of-string or a non-word char), so markdown-wrapped tokens (**@Atlas**) still linkify
  // while emails like user@host stay untouched.
  const content = useMemo(
    () => {
      // Anthropic web-search returns citation spans as `<cite index="2-1,2-2">claim</cite>`. Raw
      // HTML parsing is disabled (untrusted agent content), so without this the angle-bracket tags
      // render as literal text. We don't yet plumb the source list to the client (that needs the
      // server-tool result blocks — see ENGINE-TELEMETRY-PARITY.md / BUG-B), so unwrap to the inner
      // claim text rather than rendering a dead superscript. The second pass drops any stray/unclosed
      // tag left by a length-truncated message. (BUG-A)
      const decited = children
        .replace(/<cite\b[^>]*>([\s\S]*?)<\/cite>/gi, '$1')
        .replace(/<\/?cite\b[^>]*>/gi, '')

      // Mention lookup keyed by every string that may follow @ in the body (current label + stored
      // alias). The pill always renders the CURRENT label, so renames are reflected without touching
      // the body. resolveMention is the roster fallback (no array / unresolved free-text @).
      const refByName = new Map<string, { id: string; label: string }>()
      for (const m of mentions ?? []) {
        for (const key of [m.label, m.alias]) {
          const k = key?.trim().toLowerCase()
          if (k && !refByName.has(k)) refByName.set(k, { id: m.id, label: m.label })
        }
      }
      const lookupAgent = (name: string): { id: string; label: string } | null => {
        const ref = refByName.get(name.toLowerCase())
        if (ref) return ref
        const id = resolveMention?.(name)
        return id ? { id, label: name } : null
      }

      // Names can be multi-word ("Frontend Developer"), so capture the whole run and longest-match:
      // try the full run, trimming trailing words (and a trailing . , ; : ! ?) until it hits — pill
      // only the matched name, leave the rest as text.
      let out = mentions?.length || resolveMention || resolveChannel
        // Unicode-aware: `\p{L}\p{N}` (with the `u` flag) so agent/channel names in any script
        // (中文 · العربية · Кириллица) linkify. The capture class excludes CJK/Latin sentence
        // punctuation (。！？、 . , …), so a trailing sentence mark is never part of the token; the
        // strip below removes any trailing non-name char that DID get in (a `.`) while KEEPING the
        // name-valid connectors `_` and `-` (so an agent literally named `data-pipeline` or `agent_`
        // still resolves — `\p{P}+$` wrongly ate those).
        ? decited.replace(/(^|[^\p{L}\p{N}_])([@#])([\p{L}\p{N}._-]+(?: +[\p{L}\p{N}._-]+)*)/gu, (full, pre, sigil, token) => {
            let name = token
            for (;;) {
              const candidate = name.replace(/[^\p{L}\p{N}\s_-]+$/u, '')
              if (candidate) {
                if (sigil === '@') {
                  const hit = lookupAgent(candidate)
                  if (hit) return `${pre}[@${hit.label}](agent:${hit.id})${token.slice(candidate.length)}`
                } else {
                  const cid = resolveChannel?.(candidate)
                  if (cid) return `${pre}[#${candidate}](channel:${cid})${token.slice(candidate.length)}`
                }
              }
              if (!name.includes(' ')) return full
              name = name.slice(0, name.lastIndexOf(' '))
            }
          })
        : decited
      // Turn bare workspace paths into ws: links (code-aware) only when a file-open handler exists.
      if (onFileOpen) out = linkifyWorkspacePaths(out, fromAgentId)
      // Chat surface: a lone newline is a line break, not a CommonMark soft-break
      // that collapses to a space (markdown-to-jsx has no `breaks` option). Done last
      // so it sees the final, linkified text. See chatLineBreaks.ts.
      return applyChatLineBreaks(out)
    },
    [children, mentions, resolveMention, resolveChannel, fromAgentId, onFileOpen]
  )

  // Markdown options are stable per (fromAgentId, onFileOpen) — ChatLink closes
  // over `clickRef` (always read at click time, never on render), so the
  // memoized options stay correct even as parent callback identity churns.
  // This separation lets BLOCK-LEVEL memo work: parse cost scales O(growing
  // block) not O(whole message) under streaming (R5 / A4 in
  // `docs/specs/WORKSPACE-WEB-PERFORMANCE.md`).
  const options = useMemo<MdOptions>(() => {
    const ChatLink = ({ href, children: inner }: { href?: string; children?: ReactNode }) => {
      // Workspace file link → clickable FileCard that opens the IDE panel. Label/target come from the
      // serialized token, not `inner`, so markdown can't mangle a filename with _ or *.
      if (href?.startsWith('ws:')) {
        const target = parseWsParam(decodeURIComponent(href.slice('ws:'.length)))
        if (target) {
          return <FileCard target={target} onOpen={(t) => clickRef.current.onFileOpen?.(t)} />
        }
      }
      const isAgent = href?.startsWith('agent:')
      const isChannel = href?.startsWith('channel:')
      if (isAgent || isChannel) {
        const onClick = isAgent
          ? () => clickRef.current.onMentionClick?.(href!.slice('agent:'.length))
          : () => clickRef.current.onChannelClick?.(href!.slice('channel:'.length))
        // Mention/channel chip: faint brand tint with brand-colored text —
        // reads as an inline highlight, not a saturated block. Hover deepens
        // the tint slightly (no solid fill, no color flip) for a restrained,
        // pro feel.
        return (
          <button
            type="button"
            onClick={onClick}
            className="rounded px-1 font-semibold text-primary bg-primary/[0.14] hover:bg-primary/[0.22] transition-colors"
          >
            {inner}
          </button>
        )
      }
      return (
        <a href={href} target="_blank" rel="noreferrer" className="text-link font-medium hover:underline underline-offset-2">
          {inner}
        </a>
      )
    }

    return {
      forceBlock: true,
      disableParsingRawHTML: true,
      // Allow the custom agent:/channel: schemes; otherwise restrict to safe URLs.
      sanitizer: (value: string, _tag: string, attribute: string) => {
        if (attribute === 'href') {
          if (value.startsWith('agent:') || value.startsWith('channel:') || value.startsWith('ws:')) return value
          return /^(https?:|mailto:|tel:|#|\/)/i.test(value) ? value : null
        }
        return value
      },
      overrides: {
        a: { component: ChatLink },
        // Fenced code blocks → diagram / structured / ```file FileCard / highlighted dispatch.
        pre: { component: CodeBlock, props: { fromAgentId, onFileOpen } },
        // Paragraphs render as <div> (not <p>) so an expanded inline FileCard (block content) nests legally.
        p: { component: 'div', props: { className: 'my-0.5' } },
        ul: { props: { className: 'list-disc pl-7 my-1 space-y-1' } },
        ol: { props: { className: 'list-decimal pl-7 my-1 space-y-1' } },
        li: { props: { className: 'marker:text-muted-foreground' } },
        h1: { props: { className: 'text-base font-bold mt-2 mb-1' } },
        h2: { props: { className: 'text-[15px] font-bold mt-2 mb-1' } },
        h3: { props: { className: 'text-[15px] font-semibold mt-1.5 mb-0.5' } },
        // Inline code: neutral text on the deepest surface (--code).
        code: { props: { className: 'font-mono text-[0.85em] text-foreground bg-code border border-border rounded px-1 py-0.5' } },
        blockquote: { props: { className: 'border-l-2 border-primary/40 pl-3 my-1.5 text-muted-foreground' } },
        // Tables get their own subtle surface so they stand apart from the message body.
        // No `w-full` — tables shrink to fit their content (the natural `display: table`
        // behavior) so a 2-column "Field/Value" doesn't sprawl across the whole message column.
        table: { props: { className: 'border-collapse my-2 text-xs rounded-md overflow-hidden border border-border bg-card' } },
        th: { props: { className: 'border-b border-border bg-muted px-2.5 py-1.5 text-left font-semibold' } },
        td: { props: { className: 'border-b border-border px-2.5 py-1.5' } },
        hr: { props: { className: 'my-2 border-border' } },
      },
    }
  }, [fromAgentId, onFileOpen])

  // Split into paragraph blocks so streamed growth only re-parses the LAST
  // (growing) block. Old blocks are stable strings → MdBlock memo hits.
  // Stable, non-greedy split on blank-line breaks preserves whitespace inside
  // code fences (which never contain a literal "\n\n" outside the fence).
  const blocks = useMemo(() => content.split(/\n\n+/), [content])

  return (
    // T5 SPACING_AND_LAYOUT_SPEC.md §5: chat body is 13px --ink-2 with
    // line-height 1.55. Callers that need a different size (CommandPalette
    // 15px, trace narration 11px) pass their own `text-*`/`leading-*` in
    // `className`; tailwind-merge lets the override win. Caller is also
    // responsible for color (--ink-2 in feed; --ink-3 in trace).
    // `dir="auto"` runs the Unicode Bidi Algorithm per message so RTL content (Arabic/Hebrew) and
    // mixed bidi render in the correct visual order. CSS cannot do this — it must be the HTML attribute.
    <div dir="auto" className={cn('text-base leading-[1.55] break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_b]:text-ink-1 [&_strong]:text-ink-1', className)}>
      {blocks.map((b, i) => <MdBlock key={i} content={b} options={options} />)}
    </div>
  )
}

// markdown-to-jsx options type isn't exported; we capture the inferred shape
// from the call site so the memo + MdBlock prop stay in sync.
type MdOptions = NonNullable<React.ComponentProps<typeof Markdown>['options']>

// Per-block memo: the actual markdown parse happens here. Streaming append-only
// growth means only the last block's `content` string changes; prior blocks
// have stable content → memo hits → skip the markdown parse entirely. Default
// shallow-equal works because `options` is itself memoized in the parent.
const MdBlock = memo(function MdBlock({ content, options }: { content: string; options: MdOptions }) {
  return <Markdown options={options}>{content}</Markdown>
})
