import { useMemo } from 'react'
import { cn } from '@nomik/ui'
import { safeJson } from '../lib/json'

type DiffRow = { type: 'ctx' | 'add' | 'del'; text: string }

// Minimal LCS line diff → unified add/del/context rows (Claude-Code-style).
function diffLines(a: string, b: string): DiffRow[] {
  const aL = a.split('\n')
  const bL = b.split('\n')
  const n = aL.length
  const m = bL.length
  // Guard against pathological inputs — fall back to a plain remove-then-add.
  if (n * m > 250_000) {
    return [...aL.map((t) => ({ type: 'del' as const, text: t })), ...bL.map((t) => ({ type: 'add' as const, text: t }))]
  }
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = aL[i] === bL[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const out: DiffRow[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (aL[i] === bL[j]) { out.push({ type: 'ctx', text: aL[i] }); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: 'del', text: aL[i] }); i++ }
    else { out.push({ type: 'add', text: bL[j] }); j++ }
  }
  while (i < n) out.push({ type: 'del', text: aL[i++] })
  while (j < m) out.push({ type: 'add', text: bL[j++] })
  return out
}

export function DiffView({ oldStr, newStr }: { oldStr: string; newStr: string }) {
  const rows = useMemo(() => diffLines(oldStr ?? '', newStr ?? ''), [oldStr, newStr])
  const adds = rows.reduce((a, r) => a + (r.type === 'add' ? 1 : 0), 0)
  const dels = rows.reduce((a, r) => a + (r.type === 'del' ? 1 : 0), 0)
  return (
    <div className="mt-1 rounded-md border border-border overflow-hidden">
      <div className="flex items-center gap-2 px-2 py-1 bg-card text-label-xs font-mono border-b border-border">
        <span className="text-positive">+{adds}</span>
        <span className="text-negative">−{dels}</span>
      </div>
      <div className="text-code-xs font-mono overflow-auto max-h-80 bg-card leading-relaxed">
        {rows.map((r, i) => (
          <div
            key={i}
            className={cn(
              'px-2 whitespace-pre-wrap break-words',
              r.type === 'add' && 'bg-positive-tint text-positive',
              r.type === 'del' && 'bg-negative-tint text-negative',
              r.type === 'ctx' && 'text-muted-foreground/80'
            )}
          >
            <span className="select-none opacity-50 mr-2 inline-block w-2 text-center">{r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' '}</span>
            {r.text || ' '}
          </div>
        ))}
      </div>
    </div>
  )
}

// A scrollable code/text panel for file contents, commands, raw JSON.
export function CodeBox({ children, label }: { children: string; label?: string }) {
  if (!children) return null
  return (
    <div className="mt-1">
      {label && <div className="text-label-xs font-semibold uppercase tracking-wide mb-0.5 text-muted-foreground">{label}</div>}
      <pre className="text-code-xs font-mono rounded-md border border-border bg-card p-2 overflow-auto whitespace-pre-wrap break-words max-h-80">{children}</pre>
    </div>
  )
}

// Tool input rendered for humans: file contents / commands as real code, edits as a unified diff,
// everything else as prettified JSON. Covers all tool types.
export function ToolDetail({ name, input }: { name: string; input: Record<string, unknown> }) {
  const t = name.includes('__') ? (name.split('__').pop() as string) : name
  const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v))
  const file = str(input.file_path)
  const FileHeader = file ? <div className="font-mono text-code-xs text-info break-all mb-0.5">{file}</div> : null

  switch (t) {
    case 'Write':
      return <>{FileHeader}<CodeBox>{str(input.content)}</CodeBox></>
    case 'Edit':
      return <>{FileHeader}<DiffView oldStr={str(input.old_string)} newStr={str(input.new_string)} /></>
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? (input.edits as Array<Record<string, unknown>>) : []
      if (edits.length === 0) return <>{FileHeader}<DiffView oldStr={str(input.old_string)} newStr={str(input.new_string)} /></>
      return (
        <>
          {FileHeader}
          {edits.map((ed, i) => <DiffView key={i} oldStr={str(ed.old_string)} newStr={str(ed.new_string)} />)}
        </>
      )
    }
    case 'Read':
      return (
        <>
          {FileHeader}
          {(input.offset != null || input.limit != null) && (
            <div className="text-label-xs text-muted-foreground mt-0.5">from line {Number(input.offset ?? 0)}{input.limit != null ? ` · ${Number(input.limit)} lines` : ''}</div>
          )}
        </>
      )
    case 'Bash':
      return (
        <>
          {input.description ? <div className="text-code-xs text-muted-foreground mb-0.5">{str(input.description)}</div> : null}
          <CodeBox>{'$ ' + str(input.command)}</CodeBox>
        </>
      )
    case 'Grep':
      return <CodeBox>{`grep "${str(input.pattern)}"${input.path ? ` in ${str(input.path)}` : ''}`}</CodeBox>
    case 'Glob':
      return <CodeBox>{str(input.pattern)}</CodeBox>
    default:
      return <CodeBox>{safeJson(input)}</CodeBox>
  }
}
