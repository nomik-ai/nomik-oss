// next-UX records-plane B2 — CSV import: paste or upload a CSV, map columns to the type's fields (auto-
// matched), preview the count, and bulk-create. Best-effort — valid rows import, failures are reported per
// row (index + reason). Member-gated (creating records is a member write); records are data-risk, so the
// import executes + logs (the gate self-authorizes a human). See docs/specs/RECORDS-BULK-IMPORT-SPEC.md.
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { FileUp } from 'lucide-react'
import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Icon, Label, SimpleSelect, StateBanner, Textarea } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { parseCsv, type ParsedCsv } from '../lib/csv'
import { autoMap, buildImportRows } from '../lib/csvImport'
import { useBulkCreateRecords } from '../hooks/useRecords'
import type { ObjectType } from '../api/types'

const SKIP = '__skip'
type ImportResult = { created: number; failed: { index: number; error: string }[]; total: number }

export function CsvImportDialog({ wsId, type, onClose }: { wsId: string; type: ObjectType; onClose: () => void }) {
  const [text, setText] = useState('')
  const [parsed, setParsed] = useState<ParsedCsv | null>(null)
  const [mapping, setMapping] = useState<(string | null)[]>([])
  const [result, setResult] = useState<ImportResult | null>(null)
  const bulk = useBulkCreateRecords(wsId, type.key)

  const fieldOptions = useMemo(
    () => [{ value: SKIP, label: 'Skip' }, ...type.fields.map((f) => ({ value: f.key, label: f.label ?? f.key }))],
    [type.fields],
  )
  const mappedCount = mapping.filter(Boolean).length

  const parse = (src: string) => {
    const p = parseCsv(src)
    if (p.headers.length === 0) { toast.error('No rows found in that CSV'); return }
    setParsed(p)
    setMapping(autoMap(p.headers, type.fields))
  }
  const onFile = async (file: File | undefined) => { if (file) { const t = await file.text(); setText(t); parse(t) } }

  const runImport = () => {
    if (!parsed) return
    const rows = buildImportRows(parsed.rows, mapping, type.fields)
    bulk.mutate(rows, {
      onSuccess: (r) => {
        setResult(r)
        if (r.created > 0) toast.success(`Imported ${r.created} ${type.label}${r.created === 1 ? '' : ' records'}`)
        if (r.created === 0) toast.error('No rows imported', { description: 'Check the column mapping and required fields.' })
      },
      onError: (err) => toast.error('Import failed', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import {type.label} from CSV</DialogTitle>
        </DialogHeader>

        {result ? (
          <ResultView result={result} noun={type.label} />
        ) : !parsed ? (
          <InputStep text={text} setText={setText} onFile={onFile} />
        ) : (
          <MapStep parsed={parsed} mapping={mapping} fieldOptions={fieldOptions}
            onChange={(i, v) => setMapping((m) => m.map((cur, idx) => (idx === i ? (v === SKIP ? null : v) : cur)))} />
        )}

        <DialogFooter>
          {result ? (
            <Button onClick={onClose}>Done</Button>
          ) : !parsed ? (
            <>
              <Button variant="ghost" onClick={onClose}>Cancel</Button>
              <Button onClick={() => parse(text)} disabled={!text.trim()}>Next</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => { setParsed(null); setMapping([]) }}>Back</Button>
              <Button onClick={runImport} disabled={mappedCount === 0 || parsed.rows.length === 0 || bulk.isPending}>
                {bulk.isPending ? 'Importing…' : `Import ${parsed.rows.length} row${parsed.rows.length === 1 ? '' : 's'}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function InputStep({ text, setText, onFile }: {
  text: string; setText: (s: string) => void; onFile: (f: File | undefined) => void
}) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <Label htmlFor="csv-paste">Paste CSV, or upload a file</Label>
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-sm text-muted-foreground hover:bg-muted hover:text-foreground">
          <Icon icon={FileUp} size="xs" /> Choose file
          {/* eslint-disable-next-line no-restricted-syntax -- type="file" has no @nomik/ui equivalent */}
          <input type="file" accept=".csv,text/csv,text/plain" className="sr-only"
            onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = '' }} />
        </label>
      </div>
      <Textarea id="csv-paste" rows={10} value={text} onChange={(e) => setText(e.target.value)}
        placeholder={'name,email,tier\nAda Lovelace,ada@x.io,pro\nBo Diaz,bo@x.io,free'} className="font-mono text-xs" />
      <p className="text-code-xs text-muted-foreground">The first row is treated as column headers. Number columns expect raw values (currency in minor units, e.g. cents); multi-select cells use <code>;</code> between options.</p>
    </div>
  )
}

function MapStep({ parsed, mapping, fieldOptions, onChange }: {
  parsed: ParsedCsv; mapping: (string | null)[]; fieldOptions: { value: string; label: string }[]
  onChange: (col: number, value: string) => void
}) {
  const mappedCount = mapping.filter(Boolean).length
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Map each CSV column to a field. <span className="font-medium text-foreground">{parsed.rows.length}</span> data row{parsed.rows.length === 1 ? '' : 's'} · <span className="font-medium text-foreground">{mappedCount}</span> column{mappedCount === 1 ? '' : 's'} mapped.
      </p>
      <ul className="max-h-[48vh] space-y-1.5 overflow-y-auto pr-1">
        {parsed.headers.map((h, i) => (
          <li key={i} className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm" title={h}>
              {h || <span className="text-muted-foreground">column {i + 1}</span>}
              <span className="ml-1.5 text-code-xs text-muted-foreground/70">e.g. {parsed.rows[0]?.[i] || '—'}</span>
            </span>
            <span className="text-muted-foreground">→</span>
            <SimpleSelect aria-label={`Map column ${h || i + 1}`} className="h-8 w-44"
              value={mapping[i] ?? SKIP} onValueChange={(v) => onChange(i, v)} options={fieldOptions} />
          </li>
        ))}
      </ul>
    </div>
  )
}

function ResultView({ result, noun }: { result: ImportResult; noun: string }) {
  const ok = result.failed.length === 0
  return (
    <div className="space-y-3">
      <StateBanner tone={ok ? 'success' : result.created > 0 ? 'warning' : 'error'}
        title={`Imported ${result.created} of ${result.total} ${noun} record${result.total === 1 ? '' : 's'}`}
        body={ok ? 'Every row imported cleanly.' : `${result.failed.length} row${result.failed.length === 1 ? '' : 's'} couldn’t be imported.`} />
      {result.failed.length > 0 && (
        <ul className="max-h-[40vh] space-y-1 overflow-y-auto text-code-xs">
          {result.failed.slice(0, 50).map((f) => (
            <li key={f.index} className="flex gap-2">
              <span className="shrink-0 font-medium text-muted-foreground">Row {f.index + 2}</span>
              <span className="text-destructive">{f.error}</span>
            </li>
          ))}
          {result.failed.length > 50 && <li className="text-muted-foreground">…and {result.failed.length - 50} more.</li>}
        </ul>
      )}
    </div>
  )
}
