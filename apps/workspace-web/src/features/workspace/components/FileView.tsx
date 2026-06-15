// The one file content component — dispatches by type (image → <img>, markdown → rendered preview with a
// raw/source toggle, everything else → CodeMirror) and handles editing (drafts + save + mtime conflict)
// when `editable` and a `tabKey` are given. `mode="inline"` is the read-only, capped-height surface used
// inside chat (FileCard). Replaces the old FileViewer/FileEditor split — one component, all surfaces.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { FileWarning, Loader2, Save, Eye, Code2, GitCompare, Download } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { cn, Spinner, Icon } from '@nomik/ui'
import { Skeleton } from '@nomik/ui'
import { Button } from '@nomik/ui'
import { useFsProvider } from '@/shared/lib/fs-provider'
import type { FsScope } from '@/shared/lib/fs-provider'
import { useFile } from '../hooks/useFile'
import { useSaveFile } from '../hooks/useSaveFile'
import { useWorkspacePanelStore } from '../stores/workspacePanelStore'
import { formatBytes, isImage } from '../lib/fileMeta'
import { CodeMirrorView, type CodeMirrorHandle } from './CodeMirrorView'
import { MarkdownPreview } from './MarkdownPreview'
import { FileDiff } from './FileDiff'
import { FileNotice } from './FileNotice'

const MD_RE = /\.(md|markdown|mdx)$/i
const baseName = (p: string | null): string => (p ? p.split('/').pop() || p : '')

// Imperative handle (§3.6.8).
export interface FileViewHandle {
  focus(): void
  getSelection(): string
}

interface Props {
  scope: FsScope
  id: string | null
  path: string | null
  tabKey?: string          // enables store-backed editing (drafts keyed by tab); omit → read-only
  editable?: boolean       // the provider can write AND we want edit affordances
  mode?: 'full' | 'inline' // inline = read-only, capped height (chat)
  density?: 'comfortable' | 'compact'
  // Controlled mode (§3.6.2): when `value` is provided, the host owns the content + persistence; FileView
  // just renders + emits onChange (no store drafts, no save chip). `onDirtyChange` fires in either mode.
  value?: string
  onChange?: (value: string) => void
  onDirtyChange?: (dirty: boolean) => void
  // Slots (§3.6.2): extra toolbar content, and a custom empty state.
  slots?: { toolbar?: ReactNode; empty?: ReactNode }
  className?: string
}

export const FileView = forwardRef<FileViewHandle, Props>(function FileView(
  { scope, id, path, tabKey, editable = false, mode = 'full', density = 'comfortable', value: controlledValue, onChange: controlledOnChange, onDirtyChange, slots, className },
  ref,
) {
  const provider = useFsProvider()
  const controlled = controlledValue !== undefined
  const name = baseName(path)
  const image = isImage(name)
  const isPdf = /\.pdf$/i.test(name)
  const isMd = MD_RE.test(name)
  const inline = mode === 'inline'

  const { data, isLoading, isError, error } = useFile(scope, id, path, { enabled: !!path && !image && !isPdf })

  // Editing state (drafts live in the store, keyed by tab; only active when editable + a tab exists).
  const draftKey = tabKey ?? ''
  const draft = useWorkspacePanelStore((s) => s.drafts[draftKey])
  const setDraft = useWorkspacePanelStore((s) => s.setDraft)
  const clearDraft = useWorkspacePanelStore((s) => s.clearDraft)
  const gotoLine = useWorkspacePanelStore((s) => s.gotoLine)
  const clearGoto = useWorkspacePanelStore((s) => s.clearGoto)
  const save = useSaveFile(scope, id, path ?? '')
  const qc = useQueryClient()
  const [saving, setSaving] = useState(false)
  const [showRaw, setShowRaw] = useState(false) // markdown: false = preview, true = source/editor
  const [showDiff, setShowDiff] = useState(false) // review unsaved changes (draft vs saved)

  const editableText = !!data && !data.binary && !data.truncated && data.text != null
  // Controlled: editable when the host wired onChange. Uncontrolled: editable when write-capable + a tab.
  const canEdit = !inline && editableText && (controlled ? !!controlledOnChange : (editable && !!provider.write && !!tabKey))
  const baseText = data && data.text != null ? data.text : ''
  // Displayed content: the host's value (controlled), else the unsaved draft, else the saved bytes.
  const value = controlled ? (controlledValue as string) : ((canEdit ? draft : undefined) ?? baseText)
  const dirty = canEdit && value !== baseText

  // Surface dirty state to a host that asked for it (both modes).
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])

  const onChange = useCallback(
    (next: string) => {
      if (controlled) { controlledOnChange?.(next); return }
      if (next === baseText) clearDraft(draftKey)
      else setDraft(draftKey, next)
    },
    [controlled, controlledOnChange, baseText, draftKey, setDraft, clearDraft],
  )

  const doSave = useCallback(
    async (force = false) => {
      if (saving || !data || (!dirty && !force)) return
      setSaving(true)
      const outcome = await save(value, data.mtime, force)
      setSaving(false)
      if (outcome.status === 'saved') {
        clearDraft(draftKey)
        toast.success('Saved', { description: `${name} · ${formatBytes(outcome.size)}` })
      } else if (outcome.status === 'conflict') {
        toast.warning('File changed on disk', {
          description: 'Someone edited this file since you opened it.',
          duration: 12000,
          action: { label: 'Overwrite', onClick: () => doSave(true) },
          cancel: {
            label: 'Reload',
            onClick: () => { clearDraft(draftKey); qc.invalidateQueries({ queryKey: ['fs', provider.id, 'read', scope, id, path] }) },
          },
        })
      } else {
        toast.error(`Save failed: ${outcome.message}`)
      }
    },
    [saving, data, dirty, save, value, clearDraft, draftKey, name, qc, provider.id, scope, id, path],
  )

  const containerRef = useRef<HTMLDivElement | null>(null)
  const cmRef = useRef<CodeMirrorHandle | null>(null)
  useImperativeHandle(ref, () => ({
    focus: () => cmRef.current?.focus(),
    getSelection: () => cmRef.current?.getSelection() ?? '',
  }), [])
  useEffect(() => {
    const el = containerRef.current
    if (!el || !canEdit) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); doSave() }
    }
    el.addEventListener('keydown', onKey)
    return () => el.removeEventListener('keydown', onKey)
  }, [canEdit, doSave])

  // ── render ──
  if (!path) return <>{slots?.empty ?? <FileNotice icon={FileWarning} title="No file selected" />}</>

  // A Download link for files the IDE can't render inline (Office docs, archives, media, oversized, …).
  const downloadHref = path ? provider.downloadUrl?.(scope, id, path) : undefined
  const downloadAction = downloadHref ? (
    <a href={downloadHref} download className="mt-1 inline-flex items-center gap-1 text-xs text-primary hover:underline">
      <Icon icon={Download} size="sm" /> Download
    </a>
  ) : undefined

  if (image) {
    const url = provider.rawUrl?.(scope, id, path)
    if (!url) return <FileNotice icon={FileWarning} title="Image" detail={name} />
    return (
      <div className={cn('h-full overflow-auto bg-code p-3', className)}>
        <img src={url} alt={name} className={cn('mx-auto', inline ? 'max-h-72' : 'max-h-full')} />
      </div>
    )
  }

  if (isPdf) {
    const url = provider.rawUrl?.(scope, id, path)
    if (!url) return <FileNotice icon={FileWarning} title="PDF" detail={name} action={downloadAction} />
    // bg-white on the iframe is mode-invariant on purpose — PDFs are
    // white-canvas documents and the browser's PDF viewer paints a white
    // page. Setting the iframe background to white prevents a one-frame
    // dark flash before the viewer mounts. Don't theme this.
    return (
      <div className={cn(inline ? 'h-96' : 'h-full', className)}>
        <iframe src={url} title={name} className="h-full w-full border-0 bg-white" />
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className="space-y-2 p-3">
        <Skeleton className="h-3.5 w-1/3" />
        <Skeleton className="h-3.5 w-2/3" />
        <Skeleton className="h-3.5 w-1/2" />
      </div>
    )
  }
  if (isError || !data) {
    const notFound = (error as (Error & { status?: number }) | null)?.status === 404
    return (
      <FileNotice
        icon={FileWarning}
        title={notFound ? "File doesn't exist" : "Couldn't open file"}
        detail={notFound ? name : error instanceof Error ? error.message : undefined}
      />
    )
  }
  if (data.binary) return <FileNotice icon={FileWarning} title="Can't preview this file" detail={`${name} · ${formatBytes(data.size)}`} action={downloadAction} />
  if (data.truncated) return <FileNotice icon={FileWarning} title="File too large to display" detail={`${name} · ${formatBytes(data.size)}`} action={downloadAction} />
  if (data.text == null) return <FileNotice icon={Loader2} title="Empty" />

  // A pending line-jump (from a search hit) only applies to the full surface, and forces markdown to its
  // source view so the line is addressable.
  const wantGoto = mode === 'full' && gotoLine != null
  // Save + diff are uncontrolled-mode features (the host owns persistence in controlled mode).
  const diffing = !controlled && canEdit && dirty && showDiff
  const showPreview = isMd && !showRaw && !wantGoto && !diffing

  return (
    // Inline: a capped, scrollable box whose content grows to fit (so it actually scrolls in chat).
    // Full: fill the pane (the editor scrolls internally).
    <div ref={containerRef} className={cn('relative min-h-0', inline ? 'max-h-96 overflow-auto' : 'h-full', className)}>
      <div className="absolute right-3 top-2 z-sticky flex gap-1">
        {slots?.toolbar}
        {isMd && !diffing && (
          <Button size="xs" variant="secondary" className="shadow-sm" onClick={() => setShowRaw((v) => !v)} title={showRaw ? 'Rendered preview' : 'Source'}>
            {showRaw ? <Icon icon={Eye} size="sm" /> : <Code2 className="h-3.5 w-3.5" />}
            {showRaw ? 'Preview' : 'Source'}
          </Button>
        )}
        {!controlled && canEdit && dirty && (
          <Button size="xs" variant={diffing ? 'default' : 'secondary'} className="shadow-sm" onClick={() => setShowDiff((v) => !v)} title="Review unsaved changes">
            <Icon icon={GitCompare} size="sm" />
            Diff
          </Button>
        )}
        {!controlled && canEdit && (dirty || saving) && (
          <Button size="xs" variant="default" onClick={() => doSave()} disabled={saving} title="Save (⌘S)">
            {saving ? <Spinner size="sm" /> : <Icon icon={Save} size="sm" />}
            {saving ? 'Saving…' : 'Save'}
          </Button>
        )}
      </div>
      {diffing ? (
        <FileDiff original={baseText} modified={value} filename={name} className="h-full" />
      ) : showPreview ? (
        inline ? (
          <MarkdownPreview source={value} className={density === 'compact' ? 'text-sm' : undefined} />
        ) : (
          <div className="h-full overflow-auto">
            <MarkdownPreview source={value} className={density === 'compact' ? 'text-sm' : undefined} />
          </div>
        )
      ) : (
        <CodeMirrorView
          ref={cmRef}
          value={value}
          filename={name}
          readOnly={!canEdit}
          onChange={canEdit ? onChange : undefined}
          gotoLine={mode === 'full' ? gotoLine : undefined}
          onGoto={clearGoto}
          autoHeight={inline}
        />
      )}
    </div>
  )
})
