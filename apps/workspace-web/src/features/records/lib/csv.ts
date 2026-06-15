// next-UX records-plane B2 — a tiny RFC-4180 CSV parser (no dependency). Handles quoted fields, "" escapes,
// and commas/newlines INSIDE quotes; tolerates CRLF or LF; skips fully-blank lines. Pure + unit-tested.
// Used by the CSV import flow (../components/CsvImportDialog).

export interface ParsedCsv { headers: string[]; rows: string[][] }

/** Parse CSV text → a header row + data rows. The first record is the header. Rows map by column INDEX,
 *  so a short row just yields fewer cells (the importer reads missing columns as empty). */
export function parseCsv(text: string): ParsedCsv {
  const records = parseRecords(text)
  if (records.length === 0) return { headers: [], rows: [] }
  const [headers, ...rows] = records
  return { headers, rows }
}

function parseRecords(text: string): string[][] {
  const out: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let i = 0
  const n = text.length
  const pushCell = () => { row.push(cell); cell = '' }
  const pushRow = () => { pushCell(); out.push(row); row = [] }
  while (i < n) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue } // "" → a literal quote
        inQuotes = false; i++; continue
      }
      cell += c; i++; continue
    }
    if (c === '"') { inQuotes = true; i++; continue }
    if (c === ',') { pushCell(); i++; continue }
    if (c === '\r') { if (text[i + 1] === '\n') i++; pushRow(); i++; continue }
    if (c === '\n') { pushRow(); i++; continue }
    cell += c; i++
  }
  if (cell.length > 0 || row.length > 0) pushRow() // flush a final unterminated cell/row
  return out.filter((r) => r.some((c) => c !== '')) // drop fully-blank lines
}
