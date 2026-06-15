// 🟣 MOCK — document fixture generator (DEV-ONLY, run once; not shipped in the service).
//
// Produces a pooled library of REAL, realistically-sized files (PDF invoices /
// receipts / statements / contracts / docs, PNG receipt-scans + images, XLSX
// spreadsheets, PPTX decks, CSV exports) under services/workspaces-api/mock-documents/
// + a manifest.json. The running service NEVER imports the heavy libs here — it
// only fs.readFile's these fixtures behind the MOCK_CONNECTORS gate.
//
// Deterministic: a seeded LCG drives image noise so regeneration is reproducible.
// Run: node scripts/mock/generate-documents.mjs   (from services/workspaces-api)

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { PNG } from 'pngjs';
import ExcelJS from 'exceljs';
import pptxgen from 'pptxgenjs';
import JSZip from 'jszip';
import { mkdirSync, writeFileSync, statSync, rmSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// A fixed date stamped on every zip entry (DOCX / archive) so regeneration is
// reproducible (jszip defaults to `new Date()` per entry, which would drift).
const ZIP_DATE = new Date('2026-01-01T00:00:00Z');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '../../mock-documents');

// ── deterministic PRNG (no Math.random — reproducible fixtures) ───────────────
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

// ── PNG image generator: gradient base + tunable noise (noise ⇒ size) ─────────
function makePng(width, height, { hueSeed = 1, noise = 40, bandText = null } = {}) {
  const png = new PNG({ width, height });
  const rnd = lcg(hueSeed * 2654435761);
  // a brand-ish base gradient
  const r0 = 30 + Math.floor(rnd() * 120);
  const g0 = 40 + Math.floor(rnd() * 120);
  const b0 = 60 + Math.floor(rnd() * 150);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (width * y + x) << 2;
      const gx = x / width;
      const gy = y / height;
      let r = Math.floor(r0 + gx * 90 + gy * 40 + (rnd() - 0.5) * noise);
      let g = Math.floor(g0 + gy * 90 + (rnd() - 0.5) * noise);
      let b = Math.floor(b0 + (1 - gx) * 70 + (rnd() - 0.5) * noise);
      // a lighter "content card" band so it reads like a document image, not pure noise
      if (bandText && y > height * 0.18 && y < height * 0.82 && x > width * 0.08 && x < width * 0.92) {
        r = Math.min(255, r + 120);
        g = Math.min(255, g + 120);
        b = Math.min(255, b + 110);
        // faint horizontal "text lines"
        if (Math.floor(y / 22) % 2 === 0 && x < width * 0.86) {
          r -= 70; g -= 70; b -= 70;
        }
      }
      png.data[idx] = Math.max(0, Math.min(255, r));
      png.data[idx + 1] = Math.max(0, Math.min(255, g));
      png.data[idx + 2] = Math.max(0, Math.min(255, b));
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

// ── 5x7 bitmap font (eyeball-verified row strings; '#'=ink) ───────────────────
// No raster/canvas lib is available, so we blit real, OCR-readable text into the
// PNG "scans" + images — an agent (tesseract OCR or a vision model) must be able
// to actually READ + classify them, not stare at noise. Unknown chars → space.
const FONT5x7 = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  I: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '#####'],
  J: ['..###', '...#.', '...#.', '...#.', '#..#.', '#..#.', '.##..'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
  0: ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
  1: ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  2: ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  3: ['#####', '...#.', '..#..', '...#.', '....#', '#...#', '.###.'],
  4: ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  5: ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  6: ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  7: ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  9: ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
  '.': ['.....', '.....', '.....', '.....', '.....', '.##..', '.##..'],
  ',': ['.....', '.....', '.....', '.....', '.##..', '..#..', '.#...'],
  '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
  ':': ['.....', '.##..', '.##..', '.....', '.##..', '.##..', '.....'],
  '/': ['....#', '....#', '...#.', '..#..', '.#...', '#....', '#....'],
  '#': ['.#.#.', '.#.#.', '#####', '.#.#.', '#####', '.#.#.', '.#.#.'],
  '%': ['##..#', '##.#.', '..#..', '.#...', '#.#..', '#.##.', '#..##'],
  $: ['..#..', '.####', '#.#..', '.###.', '..#.#', '####.', '..#..'],
  '(': ['..##.', '.#...', '#....', '#....', '#....', '.#...', '..##.'],
  ')': ['.##..', '...#.', '....#', '....#', '....#', '...#.', '.##..'],
  '&': ['.##..', '#..#.', '#.#..', '.#...', '#.#.#', '#..#.', '.##.#'],
  '*': ['.....', '#.#.#', '.###.', '#####', '.###.', '#.#.#', '.....'],
  '+': ['.....', '..#..', '..#..', '#####', '..#..', '..#..', '.....'],
  '@': ['.###.', '#...#', '#.###', '#.#.#', '#.###', '#....', '.###.'],
};
/** Blit a line of (uppercased) text into a PNG at (x0,y0). scale = pixel zoom. */
function drawTextOnPng(png, x0, y0, text, { scale = 3, color = [25, 25, 25] } = {}) {
  let cx = x0;
  for (const ch of String(text).toUpperCase()) {
    const g = FONT5x7[ch] || FONT5x7[' '];
    for (let ry = 0; ry < 7; ry++) {
      const row = g[ry];
      for (let rx = 0; rx < 5; rx++) {
        if (row[rx] !== '#') continue;
        for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) {
          const px = cx + rx * scale + sx; const py = y0 + ry * scale + sy;
          if (px < 0 || px >= png.width || py < 0 || py >= png.height) continue;
          const idx = (png.width * py + px) << 2;
          png.data[idx] = color[0]; png.data[idx + 1] = color[1]; png.data[idx + 2] = color[2]; png.data[idx + 3] = 255;
        }
      }
    }
    cx += (5 + 1) * scale; // 1px inter-char gap
  }
}
/** A scan-like "paper" PNG with real, OCR-readable text lines (optional bold header). */
function makeDocumentImage(width, height, lines, { seed = 1, scale = 3, header = null } = {}) {
  const png = new PNG({ width, height });
  const rnd = lcg(seed);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const idx = (width * y + x) << 2;
    const base = Math.max(214, Math.min(255, 240 + Math.floor((rnd() - 0.5) * 16))); // off-white speckle
    png.data[idx] = png.data[idx + 1] = png.data[idx + 2] = base; png.data[idx + 3] = 255;
  }
  const left = Math.floor(width * 0.07);
  let y = Math.floor(height * 0.05);
  if (header) { drawTextOnPng(png, left, y, header, { scale: scale + 2, color: [10, 10, 10] }); y += 7 * (scale + 2) + 18; }
  for (const ln of lines) {
    drawTextOnPng(png, left, y, ln, { scale, color: [28, 28, 28] });
    y += 7 * scale + 10;
    if (y > height - 7 * scale) break;
  }
  return PNG.sync.write(png);
}

// ── seed pools (shared with the providers' data) ──────────────────────────────
const COMPANY = 'Northwind Trading Co.';
const COMPANY_ADDR = ['447 Market Street, Suite 1200', 'San Francisco, CA 94105', 'billing@northwind.example · +1 (415) 555-0142'];
const CUSTOMERS = [
  ['Acme Robotics', '1200 Innovation Way, Austin, TX 78701', 'ap@acme.io'],
  ['BrightFin Capital', '88 Wall Street, New York, NY 10005', 'finance@brightfin.co'],
  ['Verdant Farms Co', '14 Orchard Rd, Sebastopol, CA 95472', 'accounts@verdantfarms.org'],
  ['Nimbus Data', '500 Cloud Ave, Seattle, WA 98109', 'billing@nimbusdata.com'],
  ['Castello Moda Srl', 'Via Montenapoleone 8, Milano 20121', 'amministrazione@castellomoda.it'],
  ['Kleinwerk GmbH', 'Friedrichstraße 12, Berlin 10117', 'rechnung@kleinwerk.de'],
];
const LINE_ITEMS = [
  ['Consulting Services (Senior)', 'hrs', 150],
  ['Design Retainer — Monthly', 'mo', 2500],
  ['Web Hosting & Infra', 'mo', 49],
  ['Software License — Team', 'seat', 499],
  ['Onboarding & Setup', 'ea', 1200],
  ['Priority Support', 'mo', 95],
  ['Data Migration', 'hrs', 175],
  ['Custom Integration', 'ea', 3400],
];

const manifest = [];

function fontset(pdf) {
  return Promise.all([
    pdf.embedFont(StandardFonts.Helvetica),
    pdf.embedFont(StandardFonts.HelveticaBold),
    pdf.embedFont(StandardFonts.Courier),
  ]).then(([reg, bold, mono]) => ({ reg, bold, mono }));
}
const money = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Extracted-text cap. The generator KNOWS each doc's real text, so it stores it in
// the manifest — a doc-read returns THIS (deterministic, zero runtime libs), never a
// base64 blob a text agent can't round-trip. A huge source (long log / 18k-record
// json) stores only the head + a truncation marker so a "read" never floods context.
const TEXT_CAP = 12000;
function capText(s) {
  const full = String(s);
  if (full.length <= TEXT_CAP) return { text: full, truncated: false };
  return { text: full.slice(0, TEXT_CAP) + `\n…[truncated — ${full.length - TEXT_CAP} more characters; narrow with a query/filter]`, truncated: true };
}
function record(id, category, filename, mimeType, title, text = null) {
  const sizeBytes = statSync(path.join(OUT_DIR, filename)).size;
  // Field MUST be `documentId` — the service-side manifest loader keys on it.
  const entry = { documentId: id, category, filename, mimeType, sizeBytes, title };
  if (text != null) {
    const c = capText(text);
    entry.text = c.text;
    if (c.truncated) entry.textTruncated = true;
  }
  manifest.push(entry);
}

// ── INVOICES (PDF, header banner ⇒ ~90-150KB) ─────────────────────────────────
async function makeInvoice(i) {
  const pdf = await PDFDocument.create();
  const f = await fontset(pdf);
  const page = pdf.addPage([595.28, 841.89]);
  const W = 595.28;
  const banner = await pdf.embedPng(makePng(1000, 230, { hueSeed: 11 + i, noise: 55 }));
  page.drawImage(banner, { x: 0, y: 760, width: W, height: 80 });
  page.drawText(COMPANY, { x: 40, y: 800, size: 20, font: f.bold, color: rgb(1, 1, 1) });
  page.drawText('INVOICE', { x: 440, y: 800, size: 22, font: f.bold, color: rgb(1, 1, 1) });

  const cust = CUSTOMERS[i % CUSTOMERS.length];
  const invNo = 'INV-' + String(2001 + i);
  const date = `2026-${String(1 + (i % 9)).padStart(2, '0')}-${String(3 + (i % 24)).padStart(2, '0')}`;
  let y = 720;
  COMPANY_ADDR.forEach((l) => { page.drawText(l, { x: 40, y: (y -= 13), size: 9, font: f.reg, color: rgb(0.3, 0.3, 0.3) }); });
  y = 700;
  page.drawText('Bill To:', { x: 360, y, size: 10, font: f.bold });
  page.drawText(cust[0], { x: 360, y: (y -= 14), size: 10, font: f.reg });
  page.drawText(cust[1], { x: 360, y: (y -= 12), size: 9, font: f.reg, color: rgb(0.3, 0.3, 0.3) });
  page.drawText(cust[2], { x: 360, y: (y -= 12), size: 9, font: f.reg, color: rgb(0.3, 0.3, 0.3) });
  page.drawText(`Invoice #: ${invNo}`, { x: 40, y: 640, size: 10, font: f.bold });
  page.drawText(`Date: ${date}`, { x: 40, y: 626, size: 10, font: f.reg });
  page.drawText(`Due: Net 30`, { x: 40, y: 612, size: 10, font: f.reg });

  // table
  const txt = [
    COMPANY, COMPANY_ADDR.join('  '),
    `INVOICE  #${invNo}`, `Date: ${date}   Terms: Net 30`,
    `Bill To: ${cust[0]}, ${cust[1]}, ${cust[2]}`, '',
    'Description'.padEnd(38) + 'Qty  Unit   Amount',
  ];
  let ty = 575;
  page.drawRectangle({ x: 40, y: ty - 4, width: 515, height: 20, color: rgb(0.12, 0.18, 0.32) });
  ['Description', 'Qty', 'Unit', 'Amount'].forEach((h, k) => {
    page.drawText(h, { x: [46, 330, 400, 480][k], y: ty + 2, size: 10, font: f.bold, color: rgb(1, 1, 1) });
  });
  ty -= 26;
  let subtotal = 0;
  const nLines = 3 + (i % 4);
  for (let k = 0; k < nLines; k++) {
    const li = LINE_ITEMS[(i + k) % LINE_ITEMS.length];
    const qty = 1 + ((i + k) % 6);
    const amt = qty * li[2];
    subtotal += amt;
    page.drawText(li[0], { x: 46, y: ty, size: 10, font: f.reg });
    page.drawText(String(qty), { x: 334, y: ty, size: 10, font: f.reg });
    page.drawText(li[1], { x: 400, y: ty, size: 10, font: f.reg });
    page.drawText(money(amt), { x: 470, y: ty, size: 10, font: f.reg });
    page.drawLine({ start: { x: 40, y: ty - 6 }, end: { x: 555, y: ty - 6 }, thickness: 0.5, color: rgb(0.85, 0.85, 0.85) });
    txt.push(li[0].padEnd(38) + `${String(qty).padStart(3)}  ${li[1].padEnd(5)}  ${money(amt)}`);
    ty -= 22;
  }
  const tax = Math.round(subtotal * 0.0875 * 100) / 100;
  const total = subtotal + tax;
  txt.push('', `Subtotal: ${money(subtotal)}`, `Tax (8.75%): ${money(tax)}`, `Total Due: ${money(total)}`, '', `Pay via ACH or card at pay.northwind.example/${invNo}`);
  ty -= 8;
  [['Subtotal', subtotal], ['Tax (8.75%)', tax], ['Total Due', total]].forEach(([lab, val], k) => {
    const bold = k === 2;
    page.drawText(lab, { x: 400, y: ty, size: bold ? 12 : 10, font: bold ? f.bold : f.reg });
    page.drawText(money(val), { x: 480, y: ty, size: bold ? 12 : 10, font: bold ? f.bold : f.reg });
    ty -= 18;
  });
  page.drawText('Thank you for your business. Payment via ACH or card at pay.northwind.example/' + invNo, {
    x: 40, y: 80, size: 9, font: f.reg, color: rgb(0.4, 0.4, 0.4),
  });
  const file = `invoice-${invNo}.pdf`;
  writeFileSync(path.join(OUT_DIR, file), await pdf.save());
  record(`doc_invoice_${i}`, 'invoice', file, 'application/pdf', `Invoice ${invNo} — ${cust[0]} — ${money(total)}`, txt.join('\n'));
}

// ── RECEIPT (thermal-style PDF, ~6-14KB) ──────────────────────────────────────
const MERCHANTS = ['AWS', 'Starbucks', 'Uber', 'Delta Air Lines', 'Marriott', 'Figma', 'Slack', 'Office Depot'];
async function makeReceiptPdf(i) {
  const pdf = await PDFDocument.create();
  const f = await fontset(pdf);
  const page = pdf.addPage([226, 520]); // 80mm thermal
  const m = MERCHANTS[i % MERCHANTS.length];
  let y = 495;
  const line = (t, opt = {}) => { page.drawText(t, { x: opt.x ?? 16, y: (y -= opt.gap ?? 16), size: opt.size ?? 9, font: opt.bold ? f.bold : f.mono }); };
  line(m, { bold: true, size: 13, x: 70, gap: 22 });
  line('123 Commerce St, Anytown', { size: 8, x: 30 });
  line('TEL (555) 010-2233', { size: 8, x: 48 });
  line('--------------------------------', { size: 8 });
  const txt = [m, '123 Commerce St, Anytown', 'TEL (555) 010-2233', '--------------------------------'];
  let total = 0;
  const items = ['Item A', 'Item B', 'Item C', 'Service Fee', 'Item D'];
  const n = 2 + (i % 4);
  for (let k = 0; k < n; k++) {
    const amt = 3 + ((i * 7 + k * 13) % 90) + 0.99;
    total += amt;
    page.drawText(items[k % items.length], { x: 16, y: (y -= 15), size: 9, font: f.mono });
    page.drawText(money(amt), { x: 150, y, size: 9, font: f.mono });
    txt.push(`${items[k % items.length].padEnd(16)} ${money(amt)}`);
  }
  const tax = Math.round(total * 0.0875 * 100) / 100;
  const rdate = `2026-0${1 + (i % 9)}-1${i % 9}  12:0${i % 6}`;
  line('--------------------------------', { size: 8 });
  page.drawText('TAX', { x: 16, y: (y -= 15), size: 9, font: f.mono });
  page.drawText(money(tax), { x: 150, y, size: 9, font: f.mono });
  page.drawText('TOTAL', { x: 16, y: (y -= 16), size: 11, font: f.bold });
  page.drawText(money(total + tax), { x: 140, y, size: 11, font: f.bold });
  line('VISA ****4242  APPROVED', { size: 8, gap: 26 });
  line(rdate, { size: 8, x: 50 });
  line('THANK YOU!', { bold: true, x: 78, gap: 22 });
  txt.push('--------------------------------', `TAX            ${money(tax)}`, `TOTAL          ${money(total + tax)}`, 'VISA ****4242  APPROVED', rdate, 'THANK YOU!');
  const file = `receipt-${m.toLowerCase().replace(/[^a-z]/g, '')}-${i}.pdf`;
  writeFileSync(path.join(OUT_DIR, file), await pdf.save());
  record(`doc_receipt_${i}`, 'receipt', file, 'application/pdf', `Receipt — ${m} — ${money(total + tax)}`, txt.join('\n'));
}

// ── RECEIPT SCAN (PNG "photo" of a receipt — REAL, OCR-readable text) ─────────
const SCAN_ITEMS = ['COFFEE', 'SANDWICH', 'CLOUD VM HR', 'TEAM LICENSE', 'SHIPPING', 'SERVICE FEE', 'WIDGET PRO', 'SUPPORT MO', 'PARKING', 'TAXI RIDE'];
function makeReceiptScan(i) {
  const m = MERCHANTS[i % MERCHANTS.length];
  const lines = [m.toUpperCase(), '123 COMMERCE ST, ANYTOWN', 'TEL (555) 010-2233', '------------------------'];
  let total = 0;
  const n = 3 + (i % 4);
  for (let k = 0; k < n; k++) {
    const amt = 4 + ((i * 7 + k * 13) % 120) + 0.99;
    total += amt;
    const name = SCAN_ITEMS[(i + k) % SCAN_ITEMS.length];
    lines.push(`${name}${' '.repeat(Math.max(1, 16 - name.length))}$${amt.toFixed(2)}`);
  }
  const tax = Math.round(total * 0.0875 * 100) / 100;
  lines.push('------------------------');
  lines.push(`SUBTOTAL        $${total.toFixed(2)}`);
  lines.push(`TAX 8.75%       $${tax.toFixed(2)}`);
  lines.push(`TOTAL           $${(total + tax).toFixed(2)}`);
  lines.push('VISA ****4242 APPROVED');
  lines.push(`2026-0${1 + (i % 9)}-${String(1 + (i % 27)).padStart(2, '0')}  12:0${i % 6}`);
  lines.push('THANK YOU');
  const buf = makeDocumentImage(1000, 1500, lines, { seed: 200 + i, scale: 4, header: `${m.toUpperCase()} RECEIPT` });
  const file = `receipt-scan-${i}.png`;
  writeFileSync(path.join(OUT_DIR, file), buf);
  record(`doc_receiptscan_${i}`, 'receipt', file, 'image/png', `Scanned receipt — ${m} — $${(total + tax).toFixed(2)}`, [`${m.toUpperCase()} RECEIPT`, ...lines].join('\n'));
}

// ── STATEMENT (multi-page PDF + chart image, ~250-500KB) ──────────────────────
async function makeStatement(i) {
  const pdf = await PDFDocument.create();
  const f = await fontset(pdf);
  const acct = ['Operating ••1234', 'Treasury ••8842', 'Payroll ••5519'][i % 3];
  const month = ['January', 'February', 'March', 'April', 'May', 'June'][i % 6];
  const chart = await pdf.embedPng(makePng(900, 460, { hueSeed: 70 + i, noise: 90 }));
  const rnd = lcg(900 + i);
  let bal = 50000 + Math.floor(rnd() * 800000);
  const txt = [`${COMPANY} — Account Statement`, `Account: ${acct}   Period: ${month} 2026`, `Opening balance: ${money(bal)}`, '', 'Date        Description                         Amount        Balance'];
  for (let p = 0; p < 4; p++) {
    const page = pdf.addPage([595.28, 841.89]);
    page.drawText(`${COMPANY} — Account Statement`, { x: 40, y: 800, size: 14, font: f.bold });
    page.drawText(`Account: ${acct}   Period: ${month} 2026   Page ${p + 1} of 4`, { x: 40, y: 782, size: 9, font: f.reg, color: rgb(0.3, 0.3, 0.3) });
    if (p === 0) page.drawImage(chart, { x: 40, y: 560, width: 515, height: 200 });
    let ry = p === 0 ? 540 : 780;
    page.drawText('Date        Description                         Amount        Balance', { x: 40, y: ry, size: 9, font: f.bold });
    ry -= 16;
    for (let k = 0; k < 24 && ry > 60; k++) {
      const out = rnd() > 0.45;
      const amt = (5 + Math.floor(rnd() * 4000)) + Math.round(rnd() * 100) / 100;
      bal += out ? -amt : amt;
      const m = MERCHANTS[(p * 24 + k) % MERCHANTS.length];
      const dd = String(1 + ((p * 24 + k) % 27)).padStart(2, '0');
      const row = `2026-${String(i % 6 + 1).padStart(2, '0')}-${dd}  ${(m + ' payment').padEnd(34).slice(0, 34)} ${((out ? '-' : '+') + money(amt)).padStart(12)}  ${money(bal).padStart(12)}`;
      page.drawText(row, { x: 40, y: ry, size: 8, font: f.mono, color: out ? rgb(0.6, 0.1, 0.1) : rgb(0.1, 0.4, 0.1) });
      txt.push(row.replace(/\s+/g, ' '));
      ry -= 13;
    }
  }
  txt.push('', `Closing balance: ${money(bal)}`);
  const file = `statement-${acct.replace(/[^0-9]/g, '')}-${month.toLowerCase()}.pdf`;
  writeFileSync(path.join(OUT_DIR, file), await pdf.save());
  record(`doc_statement_${i}`, 'statement', file, 'application/pdf', `${month} 2026 statement — ${acct}`, txt.join('\n'));
}

// ── CONTRACT / MSA (multi-page PDF, ~90-200KB) ────────────────────────────────
const CLAUSES = [
  'SERVICES. Provider shall perform the services described in the applicable Order Form ("Services") with reasonable skill and care and in accordance with the timelines set forth therein.',
  'FEES & PAYMENT. Customer shall pay all fees within thirty (30) days of the invoice date. Late amounts accrue interest at 1.5% per month or the maximum permitted by law, whichever is lower.',
  'TERM & TERMINATION. This Agreement commences on the Effective Date and continues for an initial term of twelve (12) months, renewing automatically for successive twelve (12) month periods unless either party gives sixty (60) days written notice.',
  'CONFIDENTIALITY. Each party shall protect the other party’s Confidential Information using the same degree of care it uses for its own, and no less than a reasonable degree of care, and shall not disclose it except to those with a need to know.',
  'DATA PROTECTION. The parties shall comply with all applicable data protection laws, including the GDPR and CCPA, and the Data Processing Addendum attached as Exhibit B.',
  'LIMITATION OF LIABILITY. Except for breaches of confidentiality or indemnification obligations, neither party’s aggregate liability shall exceed the fees paid in the twelve (12) months preceding the claim.',
  'INDEMNIFICATION. Provider shall defend and indemnify Customer against third-party claims that the Services infringe such third party’s intellectual property rights.',
  'GOVERNING LAW. This Agreement is governed by the laws of the State of Delaware, without regard to its conflict-of-laws principles, and the parties consent to exclusive jurisdiction in its courts.',
];
async function makeContract(i) {
  const pdf = await PDFDocument.create();
  const f = await fontset(pdf);
  const cust = CUSTOMERS[i % CUSTOMERS.length];
  const head = await pdf.embedPng(makePng(1000, 180, { hueSeed: 300 + i, noise: 45 }));
  const wrap = (text, max) => {
    const words = text.split(' ');
    const lines = [];
    let cur = '';
    for (const w of words) { if ((cur + ' ' + w).length > max) { lines.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w; }
    if (cur) lines.push(cur);
    return lines;
  };
  let page = pdf.addPage([595.28, 841.89]);
  page.drawImage(head, { x: 0, y: 781, width: 595.28, height: 60 });
  page.drawText('MASTER SERVICES AGREEMENT', { x: 40, y: 800, size: 18, font: f.bold, color: rgb(1, 1, 1) });
  let y = 750;
  const effectiveDate = `2026-0${1 + (i % 9)}-15`;
  const txt = ['MASTER SERVICES AGREEMENT', `This Master Services Agreement ("Agreement") is entered into as of ${effectiveDate} by and between ${COMPANY} ("Provider") and ${cust[0]} ("Customer").`, '', ...CLAUSES.map((c, k) => `${k + 1}. ${c}`), '', 'IN WITNESS WHEREOF, the parties have executed this Agreement as of the Effective Date.', `${COMPANY}        ${cust[0]}`];
  page.drawText(`This Master Services Agreement ("Agreement") is entered into as of ${effectiveDate} by and between`, { x: 40, y, size: 10, font: f.reg }); y -= 14;
  page.drawText(`${COMPANY} ("Provider") and ${cust[0]} ("Customer").`, { x: 40, y, size: 10, font: f.bold }); y -= 26;
  CLAUSES.forEach((c, k) => {
    const lines = [`${k + 1}. ${c.split('.')[0]}.`, ...wrap(c.substring(c.indexOf('.') + 2), 95)];
    if (y < 120) { page = pdf.addPage([595.28, 841.89]); y = 800; }
    lines.forEach((ln, li) => {
      page.drawText(ln, { x: 40, y, size: li === 0 ? 11 : 9, font: li === 0 ? f.bold : f.reg, color: rgb(0.1, 0.1, 0.1) });
      y -= li === 0 ? 15 : 12;
      if (y < 90) { page = pdf.addPage([595.28, 841.89]); y = 800; }
    });
    y -= 8;
  });
  page.drawText('IN WITNESS WHEREOF, the parties have executed this Agreement as of the Effective Date.', { x: 40, y: y - 10, size: 9, font: f.reg }); y -= 50;
  page.drawText('_______________________', { x: 40, y, size: 10, font: f.reg });
  page.drawText('_______________________', { x: 330, y, size: 10, font: f.reg });
  page.drawText(`${COMPANY}`, { x: 40, y: y - 14, size: 9, font: f.reg });
  page.drawText(`${cust[0]}`, { x: 330, y: y - 14, size: 9, font: f.reg });
  const file = `msa-${cust[0].toLowerCase().replace(/[^a-z]/g, '')}-${i}.pdf`;
  writeFileSync(path.join(OUT_DIR, file), await pdf.save());
  record(`doc_contract_${i}`, 'contract', file, 'application/pdf', `Master Services Agreement — ${cust[0]}`, txt.join('\n'));
}

// ── DOC (a memo/report PDF with REAL, type-distinct content — classifiable) ───
const DOC_TITLES = ['Q3 Launch Plan', '2026 Operating Plan', 'Incident Postmortem — Payments Outage', 'Vendor Security Review', 'Brand Voice Guidelines', 'Pricing Experiment Memo'];
// Each doc type leads with real, distinguishable prose so pdftotext/an agent can
// classify it ("this is a postmortem" vs "a launch plan") and answer about it.
const DOC_BODIES = {
  'Q3 Launch Plan': [
    ['Objective', ['Ship the Billing v2 self-serve flow to general availability by 2026-09-15.', 'Target: 200 paid self-serve signups in the first 30 days at a blended CAC under $180.']],
    ['Workstreams', ['Engineering: metered usage + Stripe webhooks (owner: Priya). Design: pricing page + checkout (owner: Dana).', 'GTM: launch email, docs, and a webinar (owner: Marcus). Support: refund + dunning runbook (owner: Sofia).']],
    ['Launch checklist', ['Load test to 5x peak. Roll out behind a flag to 10% then 100%. On-call rota staffed for the first 72 hours.', 'Rollback plan documented; finance sign-off on the price points; legal review of the new terms.']],
    ['Risks', ['Webhook reconciliation lag could double-charge — mitigated by the idempotency key and a nightly sweep.', 'CAC may exceed plan if the paid channel underperforms; hold $20k in reserve to shift to content.']],
  ],
  '2026 Operating Plan': [
    ['Financial targets', ['ARR target $4.8M (from $3.1M), gross margin 78%, net burn under $150k/month.', 'Headcount grows from 24 to 38, weighted to engineering and customer success.']],
    ['Strategic bets', ['Bet 1: own the SMB finance-ops workflow. Bet 2: an agent platform that replaces middleware.', 'Bet 3: EU expansion with a sovereign-cloud option for regulated buyers.']],
    ['Operating cadence', ['Monthly business review on the first Tuesday; quarterly board pack two weeks before each board meeting.', 'Every team publishes a weekly metric and a top risk.']],
  ],
  'Incident Postmortem — Payments Outage': [
    ['Summary', ['On 2026-05-28 from 14:02 to 15:11 UTC, card charges failed with a 502 for ~34% of requests.', 'Impact: 1,284 failed charges, $48,200 in delayed revenue, 19 support tickets. Severity: SEV-1.']],
    ['Root cause', ['A connection-pool exhaustion in the payments service after a deploy reduced the pool size from 50 to 5.', 'Health checks stayed green (they did not exercise the DB), so the bad config reached 100% of traffic.']],
    ['Timeline', ['14:02 deploy ships. 14:09 error rate alarm. 14:31 paged on-call. 14:58 root cause found. 15:11 rollback complete.']],
    ['Action items', ['Add a DB-exercising health check (owner: Marcus, due 06-05). Gate pool-size changes behind a load test.', 'Add an automatic rollback on a 5xx spike; write a runbook for pool exhaustion.']],
  ],
  'Vendor Security Review': [
    ['Scope', ['Review of three sub-processors handling customer PII: a CRM, an email provider, and an analytics vendor.', 'Assessed SOC 2 Type II, data residency, sub-processor lists, breach history, and the DPA terms.']],
    ['Findings', ['CRM: SOC 2 current, EU residency available, acceptable. Analytics vendor: no EU residency — flagged.', 'Email provider: a 2025 breach disclosed; remediation verified; conditional approval with annual re-review.']],
    ['Recommendation', ['Approve the CRM and email provider; do NOT send EU PII to the analytics vendor until residency ships.']],
  ],
  'Brand Voice Guidelines': [
    ['Voice', ['We are clear, candid, and concrete. We prefer plain words over jargon and short sentences over long ones.', 'We never over-promise. We say what something does, then show it.']],
    ['Do / Don\'t', ['Do: lead with the outcome. Use the customer\'s words. Cite a real number.', 'Don\'t: use "revolutionary", "synergy", "best-in-class", or exclamation marks in product copy.']],
    ['Examples', ['Yes: "Reconcile a month of transactions in one click." No: "Leverage AI to revolutionize your finances!"']],
  ],
  'Pricing Experiment Memo': [
    ['Hypothesis', ['Moving the Team plan from $49 to $69/seat will raise ARPA without materially hurting conversion.', 'We expect a <8% drop in trial-to-paid and a net +25% revenue per new account.']],
    ['Design', ['50/50 holdout on new signups for 4 weeks; primary metric is 30-day revenue per signup, guardrail is conversion.', 'Minimum detectable effect 10%; ~1,400 signups needed for power 0.8.']],
    ['Result', ['Treatment +21% revenue/signup, conversion -5.6% (within guardrail). Recommendation: ship the $69 price.']],
  ],
};
async function makeDoc(i) {
  const pdf = await PDFDocument.create();
  const f = await fontset(pdf);
  const title = DOC_TITLES[i % DOC_TITLES.length];
  const sections = DOC_BODIES[title];
  const head = await pdf.embedPng(makePng(1000, 300, { hueSeed: 420 + i, noise: 70 }));
  let page = pdf.addPage([595.28, 841.89]);
  page.drawImage(head, { x: 0, y: 741, width: 595.28, height: 100 });
  page.drawText(title, { x: 40, y: 770, size: 22, font: f.bold, color: rgb(1, 1, 1) });
  page.drawText(`${COMPANY} · Confidential · 2026`, { x: 40, y: 750, size: 9, font: f.reg, color: rgb(0.9, 0.9, 0.9) });
  const wrap = (text, max) => { const w = text.split(' '); const out = []; let c = ''; for (const x of w) { if ((c + ' ' + x).length > max) { out.push(c); c = x; } else c = c ? c + ' ' + x : x; } if (c) out.push(c); return out; };
  let y = 700;
  sections.forEach(([heading, paras], s) => {
    if (y < 140) { page = pdf.addPage([595.28, 841.89]); y = 800; }
    page.drawText(`${s + 1}. ${heading}`, { x: 40, y, size: 13, font: f.bold }); y -= 18;
    for (const p of paras) for (const ln of wrap(p, 96)) {
      page.drawText(ln, { x: 40, y, size: 10, font: f.reg, color: rgb(0.15, 0.15, 0.15) }); y -= 13;
      if (y < 90) { page = pdf.addPage([595.28, 841.89]); y = 800; }
    }
    y -= 12;
  });
  const file = `doc-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}.pdf`;
  writeFileSync(path.join(OUT_DIR, file), await pdf.save());
  const docText = [title, `${COMPANY} · Confidential · 2026`, '', ...sections.flatMap(([heading, paras], s) => [`${s + 1}. ${heading}`, ...paras])].join('\n');
  record(`doc_doc_${i}`, 'doc', file, 'application/pdf', title, docText);
}

// ── SPREADSHEET (XLSX, ~25-120KB) ─────────────────────────────────────────────
const SHEET_TITLES = ['Q2 Financials', 'Budget vs Actuals', 'Sales Pipeline', 'Inventory', 'Headcount Plan', 'Cohort Retention'];
async function makeSpreadsheet(i) {
  const wb = new ExcelJS.Workbook();
  wb.creator = COMPANY;
  const title = SHEET_TITLES[i % SHEET_TITLES.length];
  const ws = wb.addWorksheet(title);
  ws.columns = [
    { header: 'Month', key: 'm', width: 14 },
    { header: 'Revenue', key: 'rev', width: 16 },
    { header: 'COGS', key: 'cogs', width: 16 },
    { header: 'Gross Profit', key: 'gp', width: 16 },
    { header: 'OpEx', key: 'opex', width: 16 },
    { header: 'Net Income', key: 'ni', width: 16 },
    { header: 'Notes', key: 'notes', width: 40 },
  ];
  ws.getRow(1).font = { bold: true };
  const rnd = lcg(500 + i);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const txt = [`${title} — ${COMPANY}`, '', 'Month       Revenue     COGS    GrossProfit    OpEx    NetIncome   Notes'];
  for (let r = 0; r < 12; r++) {
    const rev = 40000 + Math.floor(rnd() * 80000);
    const cogs = Math.floor(rev * (0.12 + rnd() * 0.1));
    const opex = Math.floor(rev * (0.4 + rnd() * 0.15));
    const notes = r % 3 === 0 ? 'On plan' : r % 3 === 1 ? 'Above forecast' : 'Watch CAC';
    ws.addRow({ m: months[r] + ' 2026', rev, cogs, gp: rev - cogs, opex, ni: rev - cogs - opex, notes });
    txt.push(`${(months[r] + ' 2026').padEnd(10)} ${money(rev).padStart(11)} ${money(cogs).padStart(9)} ${money(rev - cogs).padStart(11)} ${money(opex).padStart(9)} ${money(rev - cogs - opex).padStart(11)}  ${notes}`);
  }
  ['rev', 'cogs', 'gp', 'opex', 'ni'].forEach((k) => { ws.getColumn(k).numFmt = '$#,##0'; });
  const ws2 = wb.addWorksheet('Detail');
  ws2.columns = [{ header: 'Date', width: 14 }, { header: 'Account', width: 30 }, { header: 'Amount', width: 16 }, { header: 'Vendor', width: 24 }];
  for (let r = 0; r < 120; r++) {
    ws2.addRow([`2026-0${1 + (r % 6)}-${String(1 + (r % 27)).padStart(2, '0')}`, ['Software', 'Travel', 'Payroll', 'Marketing', 'Office'][r % 5], Math.floor(rnd() * 8000) + 50, MERCHANTS[r % MERCHANTS.length]]);
  }
  txt.push('', 'Detail sheet: 120 line-item rows — columns: Date, Account, Amount, Vendor.');
  const file = `spreadsheet-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.xlsx`;
  await wb.xlsx.writeFile(path.join(OUT_DIR, file));
  record(`doc_sheet_${i}`, 'spreadsheet', file, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', title + '.xlsx', txt.join('\n'));
}

// ── DECK (PPTX with embedded images ⇒ ~3-7MB) ─────────────────────────────────
const DECK_TITLES = ['Series A Pitch', 'Q2 Business Review', 'Product Roadmap 2026', 'All-Hands — June'];
async function makeDeck(i) {
  const pptx = new pptxgen();
  pptx.author = COMPANY;
  pptx.title = DECK_TITLES[i % DECK_TITLES.length];
  const cover = pptx.addSlide();
  cover.background = { data: 'image/png;base64,' + makePng(1280, 720, { hueSeed: 600 + i, noise: 60 }).toString('base64') };
  cover.addText(DECK_TITLES[i % DECK_TITLES.length], { x: 0.5, y: 2.6, w: 9, h: 1.2, fontSize: 40, bold: true, color: 'FFFFFF' });
  cover.addText(COMPANY + ' · Confidential · 2026', { x: 0.5, y: 4.0, w: 9, h: 0.5, fontSize: 16, color: 'EEEEEE' });
  const slideTitles = ['Problem', 'Solution', 'Market', 'Traction', 'Business Model', 'Team', 'Financials', 'The Ask'];
  for (let s = 0; s < slideTitles.length; s++) {
    const sl = pptx.addSlide();
    sl.addText(slideTitles[s], { x: 0.4, y: 0.3, w: 9, h: 0.8, fontSize: 28, bold: true, color: '1F2D52' });
    sl.addImage({ data: 'image/png;base64,' + makePng(900, 520, { hueSeed: 610 + i * 10 + s, noise: 110 }).toString('base64'), x: 0.5, y: 1.3, w: 5.5, h: 3.4 });
    sl.addText([
      { text: 'Key point one for ' + slideTitles[s] + '\n', options: { bullet: true } },
      { text: 'Supporting detail with a metric: +42% QoQ\n', options: { bullet: true } },
      { text: 'A third takeaway the audience remembers\n', options: { bullet: true } },
    ], { x: 6.2, y: 1.3, w: 3.3, h: 3.4, fontSize: 14, color: '333333' });
  }
  const file = `deck-${DECK_TITLES[i % DECK_TITLES.length].toLowerCase().replace(/[^a-z0-9]+/g, '-')}.pptx`;
  await pptx.writeFile({ fileName: path.join(OUT_DIR, file) });
  const deckText = [DECK_TITLES[i % DECK_TITLES.length], `${COMPANY} · Confidential · 2026`, '', ...slideTitles.flatMap((t) => [`Slide — ${t}`, `• Key point one for ${t}`, '• Supporting detail with a metric: +42% QoQ', '• A third takeaway the audience remembers'])].join('\n');
  record(`doc_deck_${i}`, 'deck', file, 'application/vnd.openxmlformats-officedocument.presentationml.presentation', DECK_TITLES[i % DECK_TITLES.length], deckText);
}

// ── IMAGE (PNG; a labeled "screenshot/chart/snapshot" with REAL OCR-able text) ─
// Drive/Slack/WhatsApp media. Each carries a header + a few real lines so a vision
// model or tesseract can read + classify it (not just see noise).
const IMAGE_SPECS = [
  ['CHART: REVENUE BY MONTH', ['JAN 42K  FEB 51K  MAR 58K', 'APR 63K  MAY 71K  JUN 80K', 'QOQ GROWTH +18%', 'SOURCE: FINANCE DASHBOARD']],
  ['SCREENSHOT: DASHBOARD', ['ACTIVE USERS 12480', 'ERROR RATE 0.4%', 'P95 LATENCY 220 MS', 'UPTIME 99.95%']],
  ['WHITEBOARD: ROADMAP', ['Q3 LAUNCH BILLING', 'Q3 SSO AND AUDIT LOG', 'Q4 MOBILE APP', 'OWNER: PRODUCT TEAM']],
  ['PRODUCT HERO SHOT', ['NORTHWIND TRADING CO', 'THE OPERATIONS PLATFORM', 'WWW.NORTHWIND.EXAMPLE']],
  ['EVENT BANNER', ['ALL HANDS JUNE 2026', 'FRIDAY 3 PM PT', 'AGENDA: METRICS, ROADMAP, QA']],
  ['FLOORPLAN: HQ FLOOR 12', ['ZONE A ENGINEERING', 'ZONE B SALES', 'MEETING ROOMS 1 TO 6']],
];
function makeImage(i) {
  const [header, lines] = IMAGE_SPECS[i % IMAGE_SPECS.length];
  const big = i % 2 === 0;
  const buf = makeDocumentImage(big ? 1400 : 1000, big ? 1000 : 760, lines, { seed: 800 + i, scale: big ? 5 : 4, header });
  const slug = header.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const file = `image-${slug}-${i}.png`;
  writeFileSync(path.join(OUT_DIR, file), buf);
  record(`doc_image_${i}`, 'image', file, 'image/png', header, [header, ...lines].join('\n'));
}

// ── CSV (transactions export, ~10-80KB) ───────────────────────────────────────
function makeCsv(i) {
  const rnd = lcg(950 + i);
  const rows = ['date,description,category,amount,balance'];
  let bal = 120000;
  const titles = ['transactions-export', 'customers-export', 'invoices-export', 'payouts-export'];
  for (let r = 0; r < 200 + i * 40; r++) {
    const amt = (Math.floor(rnd() * 6000) + 5 + Math.round(rnd() * 100) / 100);
    const out = rnd() > 0.4;
    bal += out ? -amt : amt;
    rows.push(`2026-0${1 + (r % 6)}-${String(1 + (r % 27)).padStart(2, '0')},${MERCHANTS[r % MERCHANTS.length]} ${out ? 'payment' : 'deposit'},${['Software', 'Travel', 'Payroll', 'Marketing', 'Income'][r % 5]},${out ? '-' : ''}${amt.toFixed(2)},${bal.toFixed(2)}`);
  }
  const file = `${titles[i % titles.length]}-${i}.csv`;
  const csvBody = rows.join('\n');
  writeFileSync(path.join(OUT_DIR, file), csvBody);
  record(`doc_csv_${i}`, 'csv', file, 'text/csv', titles[i % titles.length], `${titles[i % titles.length]} — ${rows.length - 1} rows\n${csvBody}`);
}

// ── small deterministic helpers (the script is standalone — no src imports) ───
function idToken(prefix, i, len = 12) {
  let s = ''; let v = ((i + 1) * 2654435761) >>> 0;
  const chars = 'abcdef0123456789';
  // HIGH bits — LCG low bits (`v % 16`) are degenerate (near-constant + colliding).
  for (let k = 0; k < len; k++) { v = (v * 1103515245 + 12345) >>> 0; s += chars[v >>> 28]; }
  return prefix + s;
}
const escXml = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

// ── AUDIO (real PCM WAV — size scales with duration; speech-like timbre) ──────
// Voice/STT/TTS kinds (deepgram, cartesia, vapi, twilio, livekit) get real audio.
function makeWav(seconds, seed) {
  const rate = 44100;                 // CD-quality mono 16-bit
  const n = Math.floor(seconds * rate);
  const dataLen = n * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataLen, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);                      // mono
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataLen, 40);
  const rnd = lcg(seed);
  let f = 130 + rnd() * 80;           // wandering fundamental → "voice-ish"
  for (let s = 0; s < n; s++) {
    const t = s / rate;
    if (s % 2205 === 0) f = 110 + rnd() * 130;                 // pitch drift ~20/s
    const syl = Math.pow(Math.abs(Math.sin(t * 3.1)), 0.6);     // syllable rhythm envelope
    const v = (Math.sin(2 * Math.PI * f * t) * 0.5
             + Math.sin(2 * Math.PI * f * 2.1 * t) * 0.25
             + Math.sin(2 * Math.PI * f * 3.3 * t) * 0.12
             + (rnd() - 0.5) * 0.14) * syl * 0.8;
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 30000))), 44 + s * 2);
  }
  return buf;
}
const AUDIO_SPECS = [
  ['voicemail', 8], ['voicemail', 12], ['voice-note', 21], ['voice-note', 34],
  ['call-recording', 73], ['call-recording', 96], ['support-call', 142], ['meeting-recording', 233],
];
// Deterministic transcripts (one per AUDIO_SPECS index) — the "extracted text" of an
// audio file is what an STT/transcription pass yields. Realistic SMB content that
// cross-references the other fixtures, so multi-doc reasoning scenarios are possible.
const AUDIO_TRANSCRIPTS = [
  "Hi, this is Dana from Acme Robotics calling about invoice INV-2002 — we have a question on the tax line. Please call me back at 555-0142. Thanks.",
  "Hey, it's Marcus. Reminder the vendor security review is due Friday. The analytics vendor still has no EU residency, so flag it. Call if you need anything.",
  "Note to self: for the Q3 launch, load test to five times peak before rolling out to a hundred percent. Confirm the on-call rota is staffed for seventy-two hours and the rollback plan is written down. Follow up with finance on the price points.",
  "Recap of the pricing experiment: treatment up twenty-one percent on revenue per signup, conversion down five point six percent — within the guardrail. Recommendation: ship the sixty-nine dollar Team price. Legal to review the new terms; Dana to update the pricing page. Target the eighth for the ten percent rollout.",
  "To confirm, the refund will be processed to the original card ending four-two-four-two within five to seven business days. The amount is fifty-eight dollars and sixty-nine cents for the duplicate AWS charge. I've noted the ticket number. Anything else I can help with? Thanks for calling Northwind support.",
  "The contract renewal is up in sixty days; our current term auto-renews unless we give written notice. Given the usage growth I'd recommend the team tier. The limitation-of-liability clause caps at the fees paid in the prior twelve months. Let's get the order form to procurement by end of week.",
  "Customer reports card charges failing with a five-oh-two error since about two PM. We had a deploy at fourteen-oh-two that reduced the connection pool from fifty to five. Rolling back now. Confirmed — error rate back to baseline as of fifteen-eleven. Impact about twelve hundred failed charges. We'll write the postmortem and add a DB-exercising health check.",
  "Weekly leadership sync. Present: Jordan, Priya, Marcus, Dana. Decisions: ship Billing v2 to ten percent on the eighth, freeze new hiring until Q4, approve the sixty-nine dollar Team price. Action items: Priya finalizes webhooks by the fifth, Marcus drafts the launch email by the fourth, Dana ships the pricing page by the sixth. ARR target four point eight million; net revenue retention one nineteen.",
];
function makeAudio(i) {
  const [label, sec] = AUDIO_SPECS[i];
  const file = `audio-${label}-${i}.wav`;
  writeFileSync(path.join(OUT_DIR, file), makeWav(sec, 1700 + i * 37));
  const dur = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  const transcript = `Transcript — ${label.replace(/-/g, ' ')} (${dur})\n\n${AUDIO_TRANSCRIPTS[i] ?? ''}`;
  record(`doc_audio_${i}`, 'audio', file, 'audio/wav', `${label.replace(/-/g, ' ')} (${dur})`, transcript);
}

// ── ARCHIVE (real ZIP — logs/exports/repo-snapshots/backups) ──────────────────
// Dev/infra kinds (github release assets + repo archive, cloudflare logs, zapier
// + supabase exports) get real, openable .zip files; the "snapshot" variant is large.
async function makeArchive(i) {
  const kinds = ['logs', 'data-export', 'repo-snapshot', 'backup'];
  const kind = kinds[i % kinds.length];
  const zip = new JSZip();
  zip.file('README.md', `# ${kind}\n\nGenerated export for ${COMPANY}.\nCreated 2026-06-01.\n`, { date: ZIP_DATE });
  zip.file('manifest.json', JSON.stringify({ kind, format: 1, created: '2026-06-01' }, null, 2), { date: ZIP_DATE });
  let csv = 'id,name,category,amount\n';
  for (let r = 0; r < 600 + i * 250; r++) csv += `${idToken('rec_', r)},Item ${r},${['Software', 'Travel', 'Payroll', 'Marketing', 'Office'][r % 5]},${(r * 7) % 9000}.00\n`;
  zip.file('data/records.csv', csv, { date: ZIP_DATE });
  const big = i % 4 === 2; // repo-snapshot is the large variant (embedded assets + source)
  if (big) {
    for (let k = 0; k < 6; k++) zip.file(`assets/img-${k}.png`, makePng(1200, 900, { hueSeed: 1300 + i * 10 + k, noise: 150 }), { date: ZIP_DATE });
    zip.file('src/index.ts', `// ${kind} source snapshot\n${'export const x = 1;\n'.repeat(20000)}`, { date: ZIP_DATE });
    zip.file('package.json', JSON.stringify({ name: kind, version: '1.0.0' }, null, 2), { date: ZIP_DATE });
  }
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const file = `archive-${kind}-${i}.zip`;
  writeFileSync(path.join(OUT_DIR, file), buf);
  const txt = [`Archive: ${kind} (${COMPANY})`, '', 'Contents:', '- README.md', '- manifest.json', `- data/records.csv (${600 + i * 250} rows: id,name,category,amount)`];
  if (big) txt.push('- assets/img-0.png … img-5.png (embedded images)', '- src/index.ts (source snapshot)', '- package.json');
  txt.push('', `README.md: # ${kind} — generated export for ${COMPANY}, created 2026-06-01.`);
  record(`doc_archive_${i}`, 'archive', file, 'application/zip', `${kind} archive`, txt.join('\n'));
}

// ── WORD (real, minimal-OOXML DOCX) — proposals / SOWs / letters / memos ──────
const DOCX_BODIES = {
  'Project Proposal': ['Overview: Northwind proposes to design and ship a self-serve billing flow for Acme Robotics over a 10-week engagement.', 'Scope: metered usage, Stripe integration, a pricing page, and a refund/dunning runbook. Out of scope: tax filing and ERP sync.', 'Milestones: M1 discovery (wk2), M2 checkout MVP (wk5), M3 GA + handover (wk10).', 'Fees: $48,000 fixed, billed 40/30/30 at each milestone. Net 30. Travel billed at cost.', 'Acceptance: each milestone is accepted when the demo passes the agreed checklist; silence for 5 business days is acceptance.'],
  'Statement of Work': ['This SOW is governed by the Master Services Agreement dated 2026-05-15 between Northwind Trading Co and Acme Robotics.', 'Deliverables: (1) a deployed billing service, (2) admin docs, (3) two training sessions. Provider supplies the team; Customer supplies a product owner.', 'Timeline: 2026-07-01 to 2026-09-10. Change requests are quoted and require written approval.', 'Fees: time-and-materials, capped at $62,000, invoiced monthly. Expenses pre-approved over $500.'],
  'Engagement Letter': ['Dear Acme Robotics, thank you for engaging Northwind Trading Co. This letter confirms the terms of our advisory engagement.', 'We will advise on finance-ops automation and provide a written assessment within 30 days. Our fee is $12,000, due on delivery.', 'Either party may terminate with 14 days notice. Confidential information will be protected per the attached NDA. Please countersign below.'],
  'Policy Memo': ['Subject: Expense and reimbursement policy, effective 2026-06-01. Applies to all employees and contractors.', 'Receipts are required for any expense over $25. Submit within 30 days. Travel must be booked through the approved tool.', 'Cards are for business use only. Personal charges are recovered from the next payroll. Questions to finance@northwind.example.'],
  'Meeting Notes': ['Weekly leadership sync — 2026-06-01. Present: Jordan, Priya, Marcus, Dana. Absent: Sofia (PTO).', 'Decisions: ship Billing v2 to 10% on 2026-06-08; freeze new hiring until Q4; approve the $69 Team price.', 'Action items: Priya to finalize webhooks (06-05); Marcus to draft the launch email (06-04); Dana to ship the pricing page (06-06).'],
  'One-Pager': ['Northwind is the operations platform for SMBs — reconcile finances, chase invoices, and run workflows from one place.', 'Traction: 240 paying teams, $3.1M ARR, 18% QoQ growth, net revenue retention 119%.', 'Ask: we are raising a $6M Series A to expand the agent platform and enter the EU market.'],
};
async function makeDocx(i) {
  const titles = ['Project Proposal', 'Statement of Work', 'Engagement Letter', 'Policy Memo', 'Meeting Notes', 'One-Pager'];
  const title = titles[i % titles.length];
  const real = DOCX_BODIES[title];
  const paras = [title, `${COMPANY} · Confidential · 2026`, ...real];
  // Pad to a realistic length by repeating the real content under numbered headings
  // (keeps the doc classifiable — the lead + headings are real, not lorem).
  for (let s = 0; s < 5; s++) { paras.push(`${s + 1}. ${['Background', 'Scope', 'Terms', 'Timeline', 'Next Steps'][s]}`); for (const p of real) paras.push(p); }
  const body = paras.map((p) => `<w:p><w:r><w:t xml:space="preserve">${escXml(p)}</w:t></w:r></w:p>`).join('');
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`;
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>', { date: ZIP_DATE });
  zip.folder('_rels').file('.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>', { date: ZIP_DATE });
  zip.folder('word').file('document.xml', documentXml, { date: ZIP_DATE });
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const file = `word-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${i}.docx`;
  writeFileSync(path.join(OUT_DIR, file), buf);
  record(`doc_word_${i}`, 'word', file, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', title, paras.join('\n'));
}

// ── JSON (API exports / webhook logs / config / analytics dumps) ──────────────
function makeJson(i) {
  const kinds = ['api-export', 'webhook-log', 'config-snapshot', 'analytics-dump'];
  const kind = kinds[i % kinds.length];
  const rnd = lcg(2500 + i);
  const n = i % 4 === 3 ? 18000 : i % 4 === 0 ? 3500 : 180; // analytics-dump is large
  const records = [];
  for (let r = 0; r < n; r++) {
    records.push({ id: idToken('rec_', r), ts: `2026-${String(1 + (r % 6)).padStart(2, '0')}-${String(1 + (r % 27)).padStart(2, '0')}T12:00:00Z`, type: ['create', 'update', 'delete', 'sync'][r % 4], actor: ['svc', 'admin', 'system', 'user'][r % 4], amount: Math.floor(rnd() * 100000) / 100, ok: r % 7 !== 0 });
  }
  const file = `${kind}-${i}.json`;
  writeFileSync(path.join(OUT_DIR, file), JSON.stringify({ kind, exportedAt: '2026-06-01T12:00:00Z', count: n, records }, null, 2));
  const sampleText = `${kind} export — ${n} records. Fields: id, ts, type, actor, amount, ok.\n\nFirst records:\n${JSON.stringify(records.slice(0, 8), null, 2)}`;
  record(`doc_json_${i}`, 'json', file, 'application/json', `${kind} (${n} records)`, sampleText);
}

// ── TEXT (txt notes / md readmes / html email bodies / large .log files) ──────
function makeText(i) {
  const specs = [
    ['notes', 'txt', 'text/plain', 120],
    ['readme', 'md', 'text/markdown', 240],
    ['email-body', 'html', 'text/html', 80],
    ['server', 'log', 'text/plain', 22000],   // large log
    ['access', 'log', 'text/plain', 14000],
    ['changelog', 'md', 'text/markdown', 400],
  ];
  const [name, ext, mime, lines] = specs[i % specs.length];
  const rnd = lcg(2600 + i);
  let content;
  if (ext === 'log') {
    const levels = ['INFO', 'DEBUG', 'WARN', 'ERROR'];
    const out = [];
    for (let l = 0; l < lines; l++) out.push(`2026-06-01T${String(l % 24).padStart(2, '0')}:${String(l % 60).padStart(2, '0')}:${String(l % 60).padStart(2, '0')}.${String(l % 1000).padStart(3, '0')}Z ${levels[l % 4]} [req=${idToken('', l, 8)}] handler completed in ${Math.floor(rnd() * 800)}ms status=${[200, 200, 201, 404, 500][l % 5]}`);
    content = out.join('\n');
  } else if (ext === 'html') {
    content = `<!doctype html><html><head><meta charset="utf-8"><title>Message</title></head><body><h1>Hi there,</h1>${Array.from({ length: lines }, (_, l) => `<p>Paragraph ${l + 1}: thanks for reaching out — here is the update you asked about, with the relevant figures and next steps.</p>`).join('')}<p>Best,<br>${COMPANY}</p></body></html>`;
  } else {
    const head = ext === 'md' ? `# ${name}\n\n` : '';
    content = head + Array.from({ length: lines }, (_, l) => (ext === 'md' ? `- Item ${l + 1}: ` : `${l + 1}. `) + 'a concise line of real-looking content for the document body.').join('\n');
  }
  const file = `text-${name}-${i}.${ext}`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_text_${i}`, 'text', file, mime, `${name}.${ext}`, content);
}

// ── REPORT (large multi-page PDF — annual report / data-room / whitepaper) ─────
const REPORT_TITLES = ['Annual Report 2026', 'Diligence Data Room', 'Security Whitepaper', 'Market Analysis'];
async function makeReport(i) {
  const pdf = await PDFDocument.create();
  const f = await fontset(pdf);
  const title = REPORT_TITLES[i % REPORT_TITLES.length];
  const rnd = lcg(2800 + i);
  const head = await pdf.embedPng(makePng(1000, 240, { hueSeed: 2800 + i, noise: 75 }));
  const nPages = 38 + (i % 3) * 16; // 38..70 pages
  // Real, type-distinct section headings + a real exec summary on page 1, so the
  // report is classifiable and an agent can answer questions about it.
  const REPORT_BODY = {
    'Annual Report 2026': { summary: 'In 2026 Northwind grew ARR to $4.8M (+55%), expanded to 38 employees, and reached cash-flow breakeven in Q4. Net revenue retention was 119%.', sections: ['Letter from the CEO', 'Financial Highlights', 'Revenue & Margin', 'Product & Engineering', 'Go-to-Market', 'Risk Factors', 'Outlook 2027'] },
    'Diligence Data Room': { summary: 'This index organizes the diligence materials for the Series A: corporate, financial, commercial, technical, and legal sections, each with a document list and access log.', sections: ['Corporate & Cap Table', 'Financial Statements', 'Customer Contracts', 'Technology & Security', 'IP & Trademarks', 'Litigation & Compliance', 'HR & Equity'] },
    'Security Whitepaper': { summary: 'Northwind protects customer data with tenant isolation (row-level security), encryption in transit and at rest, least-privilege access, and SOC 2 Type II controls.', sections: ['Architecture', 'Data Isolation (RLS)', 'Encryption', 'Access Control', 'Incident Response', 'Sub-processors', 'Compliance & Audits'] },
    'Market Analysis': { summary: 'The SMB finance-ops automation market is ~$14B and growing 21% annually. The middle layer — connecting records and replacing middleware — is the durable wedge.', sections: ['Market Size & Growth', 'Segmentation', 'Competitive Landscape', 'Buyer Personas', 'Pricing Benchmarks', 'Adoption Barriers', 'Our Position'] },
  }[title];
  for (let p = 0; p < nPages; p++) {
    const page = pdf.addPage([595.28, 841.89]);
    if (p === 0) { page.drawImage(head, { x: 0, y: 760, width: 595.28, height: 80 }); page.drawText(title, { x: 40, y: 792, size: 22, font: f.bold, color: rgb(1, 1, 1) }); }
    if (p > 0 && p % 7 === 0) page.drawImage(await pdf.embedPng(makePng(820, 360, { hueSeed: 2900 + i * 20 + p, noise: 95 })), { x: 40, y: 470, width: 515, height: 230 });
    let y = p === 0 ? 730 : (p % 7 === 0 ? 440 : 800);
    const heading = p === 0 ? 'Executive Summary' : REPORT_BODY.sections[p % REPORT_BODY.sections.length];
    page.drawText(`${title} — ${heading} — p.${p + 1}/${nPages}`, { x: 40, y, size: 9, font: f.bold, color: rgb(0.25, 0.25, 0.25) }); y -= 20;
    const para = p === 0 ? REPORT_BODY.summary : `Section: ${heading}. ` + 'This section documents the relevant findings, the supporting figures sourced from the systems of record, the assumptions made, and the open items to resolve before the next review.';
    for (let l = 0; l < 44 && y > 60; l++) { page.drawText(para.slice(0, 92 + Math.floor(rnd() * 6)), { x: 40, y, size: 10, font: f.reg, color: rgb(0.15, 0.15, 0.15) }); y -= 14; }
  }
  const file = `report-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${i}.pdf`;
  writeFileSync(path.join(OUT_DIR, file), await pdf.save());
  const reportText = [title, `${COMPANY} · ${nPages} pages`, '', 'Executive Summary:', REPORT_BODY.summary, '', 'Sections:', ...REPORT_BODY.sections.map((s) => `- ${s}`)].join('\n');
  record(`doc_report_${i}`, 'report', file, 'application/pdf', `${title} (${nPages}pp)`, reportText);
}

// ── XL IMAGE (hi-res PNG ~10-18MB — a large, OCR-readable scanned document) ───
const XL_SPECS = [
  ['HI-RES DOCUMENT SCAN', ['MASTER SERVICES AGREEMENT', 'BETWEEN NORTHWIND TRADING CO', 'AND ACME ROBOTICS', 'EFFECTIVE 2026-05-15', 'PAGE 1 OF 12']],
  ['POSTER ARTWORK', ['NORTHWIND SUMMER LAUNCH', 'NEW PLATFORM 2026', 'JOIN THE WAITLIST', 'NORTHWIND.EXAMPLE/LAUNCH']],
  ['SITE PHOTO (ANNOTATED)', ['WAREHOUSE 7 NORTH DOCK', 'INSPECTION 2026-06-01', 'STATUS: PASS', 'INSPECTOR: M BELL']],
  ['FLOORPLAN HI-RES', ['BUILDING C LEVEL 2', 'NORTH WING OFFICES', 'CAPACITY 84 SEATS', 'FIRE EXITS A B C']],
];
function makeBigImage(i) {
  const [header, lines] = XL_SPECS[i % XL_SPECS.length];
  const buf = makeDocumentImage(3000, 2200, lines, { seed: 1800 + i, scale: 9, header });
  const slug = header.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const file = `image-xl-${slug}-${i}.png`;
  writeFileSync(path.join(OUT_DIR, file), buf);
  record(`doc_imagexl_${i}`, 'image', file, 'image/png', `${header} (hi-res)`, [header, ...lines].join('\n'));
}

// ── EMAIL (.eml — real RFC-822; gmail/outlook attachments, forwarded threads) ──
// Each carries real headers + a body that cross-references the other fixtures, so
// "find the overdue-invoice email and read it" works end to end. Pure text ⇒ fully
// deterministic, and the stored text IS the file content.
const EML_SPECS = [
  { from: 'ap@acme.io', to: 'billing@northwind.example', subj: 'Re: Invoice INV-2006 — payment timing', date: 'Tue, 03 Jun 2026 09:14:00 -0700',
    body: ['Hi,', '', 'Thanks for the reminder. Invoice INV-2006 for $4,800.00 is approved and will go out in our next ACH run on June 6th. Sorry for the delay — it was held up in our switch to a new AP system.', '', 'Can you confirm the remittance email so the payment advice reaches the right inbox?', '', 'Best,', 'Dana — Acme Robotics AP'] },
  { from: 'billing@northwind.example', to: 'ap@acme.io', subj: 'Invoice INV-2006 is 15 days overdue', date: 'Mon, 02 Jun 2026 08:00:00 -0700',
    body: ['Hello Acme Robotics,', '', 'Our records show invoice INV-2006 ($4,800.00, dated 2026-04-18, Net 30) is now 15 days past due. Please arrange payment at your earliest convenience.', '', 'If payment is already in flight, kindly disregard this notice and send the remittance advice.', '', 'Thank you,', 'Northwind Trading Co — Accounts Receivable'] },
  { from: 'security@northwind.example', to: 'leadership@northwind.example', subj: 'Vendor security review — analytics vendor flagged', date: 'Fri, 30 May 2026 16:20:00 -0700',
    body: ['Team,', '', 'The vendor security review is complete. Summary: the CRM and email provider are approved. The analytics vendor is FLAGGED — no EU data residency available — so we should not route EU PII to it until residency ships.', '', 'Full write-up is in the Vendor Security Review doc. Decision needed by Friday.', '', 'Marcus'] },
  { from: 'noreply@stripe.example', to: 'billing@northwind.example', subj: 'Your payout of $12,480.00 is on the way', date: 'Thu, 29 May 2026 02:00:00 -0700',
    body: ['Hi Northwind Trading Co,', '', 'A payout of $12,480.00 has been initiated to your bank account ending 1234 and should arrive within 2 business days.', '', 'This payout covers 38 charges less refunds and fees. A detailed breakdown is attached as a CSV.', '', '— Stripe'] },
];
function makeEml(i) {
  const e = EML_SPECS[i % EML_SPECS.length];
  const msgId = `<${idToken('', i, 16)}@northwind.example>`;
  const content = [
    `From: ${e.from}`, `To: ${e.to}`, `Subject: ${e.subj}`, `Date: ${e.date}`,
    `Message-ID: ${msgId}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '',
    ...e.body,
  ].join('\n');
  const file = `email-${e.subj.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28).replace(/^-|-$/g, '')}-${i}.eml`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_email_${i}`, 'email', file, 'message/rfc822', e.subj, content);
}

// ── CALENDAR (.ics — real iCalendar; meeting invites from gmail/calendar) ──────
const ICS_SPECS = [
  { summary: 'Q2 Board Meeting', start: '20260612T160000Z', end: '20260612T173000Z', loc: 'Boardroom / Zoom', desc: 'Quarterly board review. Pre-read: Q2 Business Review deck + 2026 Operating Plan.' },
  { summary: 'All-Hands — June', start: '20260620T220000Z', end: '20260620T230000Z', loc: 'HQ Floor 12 + livestream', desc: 'Company all-hands. Agenda: metrics, roadmap, QA.' },
  { summary: 'Billing v2 launch go/no-go', start: '20260608T170000Z', end: '20260608T173000Z', loc: 'War room', desc: 'Decision: roll Billing v2 to 10%. Owners: Priya, Marcus, Dana.' },
];
function makeIcs(i) {
  const e = ICS_SPECS[i % ICS_SPECS.length];
  const uid = `${idToken('', i, 16)}@northwind.example`;
  const content = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Northwind Trading Co//Calendar//EN', 'CALSCALE:GREGORIAN', 'METHOD:REQUEST',
    'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20260601T120000Z', `DTSTART:${e.start}`, `DTEND:${e.end}`,
    `SUMMARY:${e.summary}`, `LOCATION:${e.loc}`, `DESCRIPTION:${e.desc}`,
    'ORGANIZER;CN=Northwind:mailto:events@northwind.example', 'STATUS:CONFIRMED', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\n');
  const file = `calendar-${e.summary.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24).replace(/^-|-$/g, '')}-${i}.ics`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_calendar_${i}`, 'calendar', file, 'text/calendar', e.summary, content);
}

// ── CONTACT (.vcf — real vCard; CRM contact exports) ──────────────────────────
function makeVcf(i) {
  const c = CUSTOMERS[i % CUSTOMERS.length];
  const names = [['Dana', 'Reyes', 'AP Manager'], ['Marcus', 'Bell', 'Head of Security'], ['Priya', 'Shah', 'VP Engineering'], ['Sofia', 'Lund', 'Support Lead'], ['Jordan', 'Kim', 'CEO'], ['Lena', 'Vogt', 'Controller']][i % 6];
  const content = [
    'BEGIN:VCARD', 'VERSION:3.0', `N:${names[1]};${names[0]};;;`, `FN:${names[0]} ${names[1]}`,
    `ORG:${c[0]}`, `TITLE:${names[2]}`, `EMAIL;TYPE=work:${c[2]}`, `TEL;TYPE=work,voice:+1-415-555-01${String(40 + i).slice(-2)}`,
    `ADR;TYPE=work:;;${c[1]}`, 'END:VCARD',
  ].join('\n');
  const file = `contact-${names[0].toLowerCase()}-${names[1].toLowerCase()}-${i}.vcf`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_contact_${i}`, 'contact', file, 'text/vcard', `${names[0]} ${names[1]} — ${c[0]}`, content);
}

// ── E-INVOICE (.xml — UBL-style structured invoice; e-invoicing / EDI feeds) ──
function makeXmlInvoice(i) {
  const cust = CUSTOMERS[i % CUSTOMERS.length];
  const invNo = 'EINV-' + String(3001 + i);
  const lines = LINE_ITEMS.slice(0, 2 + (i % 3));
  let total = 0;
  const lineXml = lines.map((li, k) => {
    const qty = 1 + ((i + k) % 4); const amt = qty * li[2]; total += amt;
    return `    <InvoiceLine><ID>${k + 1}</ID><Description>${escXml(li[0])}</Description><Quantity unitCode="${li[1]}">${qty}</Quantity><LineExtensionAmount currencyID="USD">${amt.toFixed(2)}</LineExtensionAmount></InvoiceLine>`;
  }).join('\n');
  const tax = Math.round(total * 0.0875 * 100) / 100;
  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">',
    `  <ID>${invNo}</ID>`, '  <IssueDate>2026-05-' + String(1 + (i % 27)).padStart(2, '0') + '</IssueDate>', '  <InvoiceTypeCode>380</InvoiceTypeCode>', '  <DocumentCurrencyCode>USD</DocumentCurrencyCode>',
    `  <AccountingSupplierParty><Party><PartyName><Name>${escXml(COMPANY)}</Name></PartyName></Party></AccountingSupplierParty>`,
    `  <AccountingCustomerParty><Party><PartyName><Name>${escXml(cust[0])}</Name></PartyName></Party></AccountingCustomerParty>`,
    '  <InvoiceLines>', lineXml, '  </InvoiceLines>',
    `  <TaxTotal><TaxAmount currencyID="USD">${tax.toFixed(2)}</TaxAmount></TaxTotal>`,
    `  <LegalMonetaryTotal><LineExtensionAmount currencyID="USD">${total.toFixed(2)}</LineExtensionAmount><PayableAmount currencyID="USD">${(total + tax).toFixed(2)}</PayableAmount></LegalMonetaryTotal>`,
    '</Invoice>',
  ].join('\n');
  const file = `einvoice-${invNo}.xml`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_einvoice_${i}`, 'einvoice', file, 'application/xml', `E-invoice ${invNo} — ${cust[0]} — ${money(total + tax)}`, content);
}

// ── TSV (tab-separated export — common BI / warehouse dump) ────────────────────
function makeTsv(i) {
  const rnd = lcg(3100 + i);
  const titles = ['orders-export', 'subscribers-export', 'refunds-export'];
  const rows = ['order_id\tcustomer\tplan\tmrr_usd\tstatus\tcreated'];
  for (let r = 0; r < 80 + i * 30; r++) {
    rows.push(`${idToken('ord_', r, 8)}\t${CUSTOMERS[r % CUSTOMERS.length][0]}\t${['Starter', 'Team', 'Business'][r % 3]}\t${(49 + Math.floor(rnd() * 600))}\t${['active', 'active', 'past_due', 'canceled'][r % 4]}\t2026-0${1 + (r % 6)}-${String(1 + (r % 27)).padStart(2, '0')}`);
  }
  const body = rows.join('\n');
  const file = `${titles[i % titles.length]}-${i}.tsv`;
  writeFileSync(path.join(OUT_DIR, file), body);
  record(`doc_tsv_${i}`, 'tsv', file, 'text/tab-separated-values', `${titles[i % titles.length]} (${rows.length - 1} rows)`, `${titles[i % titles.length]} — ${rows.length - 1} rows\n${body}`);
}

// ── YAML (config / deploy manifest — devops connectors) ───────────────────────
function makeYaml(i) {
  const kinds = ['deploy', 'service-config', 'ci-pipeline'];
  const kind = kinds[i % kinds.length];
  const content = [
    `# ${kind} for ${COMPANY}`, `name: ${kind}-${i}`, 'version: 1', 'environment: production',
    'services:', '  api:', `    image: northwind/api:2026.${i}`, '    replicas: 3',
    '    resources:', '      cpu: "2"', '      memory: 2Gi', '    env:',
    '      DATABASE_URL: postgres://db:5432/northwind', '      LOG_LEVEL: info',
    '  worker:', `    image: northwind/worker:2026.${i}`, '    replicas: 2',
    'rollout:', '    strategy: canary', '    steps: [10, 50, 100]', '    healthcheck: /health',
  ].join('\n');
  const file = `config-${kind}-${i}.yaml`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_yaml_${i}`, 'config', file, 'application/yaml', `${kind} config`, content);
}

// ── FINANCE INTERCHANGE — the formats an SMB finance agent actually meets ──────
// OFX/QFX (bank/CC download), MT940 (SWIFT statement), camt.053 (ISO 20022 XML),
// EDI X12 810 (invoice), IIF (QuickBooks). All real, text, deterministic, readable.

function bankTxns(i, n) {
  const rnd = lcg(4000 + i);
  let bal = 50000 + Math.floor(rnd() * 200000);
  const out = [];
  for (let k = 0; k < n; k++) {
    const debit = rnd() > 0.4;
    const amt = Math.round((5 + rnd() * 4000) * 100) / 100;
    bal += debit ? -amt : amt;
    out.push({ debit, amt, bal: Math.round(bal * 100) / 100, m: MERCHANTS[(i + k) % MERCHANTS.length], dd: String(1 + ((i + k) % 27)).padStart(2, '0'), mm: String(1 + (i % 6)).padStart(2, '0'), fitid: idToken('', i * 100 + k, 12) });
  }
  return { txns: out, closing: Math.round(bal * 100) / 100, opening: 50000 + Math.floor(lcg(4000 + i)() * 200000) };
}

function makeOfx(i) {
  const acct = ['0001231234', '8842009', '5519114'][i % 3];
  const isQfx = i % 2 === 1;
  const { txns, closing } = bankTxns(i, 18 + (i % 12));
  const lines = [
    'OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'SECURITY:NONE', 'ENCODING:USASCII',
    'CHARSET:1252', 'COMPRESSION:NONE', 'OLDFILEUID:NONE', 'NEWFILEUID:NONE', '',
    '<OFX>', '<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS>',
    '<DTSERVER>20260601120000<LANGUAGE>ENG<FI><ORG>Northwind Bank<FID>10898</FI></SONRS></SIGNONMSGSRSV1>',
    '<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>',
    '<STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>021000021<ACCTID>' + acct + '<ACCTTYPE>CHECKING</BANKACCTFROM>',
    '<BANKTRANLIST><DTSTART>20260101<DTEND>20260131',
  ];
  for (const t of txns) {
    lines.push(`<STMTTRN><TRNTYPE>${t.debit ? 'DEBIT' : 'CREDIT'}<DTPOSTED>2026${t.mm}${t.dd}120000<TRNAMT>${(t.debit ? -t.amt : t.amt).toFixed(2)}<FITID>${t.fitid}<NAME>${t.m}<MEMO>${t.m} ${t.debit ? 'payment' : 'deposit'}</STMTTRN>`);
  }
  lines.push('</BANKTRANLIST>', `<LEDGERBAL><BALAMT>${closing.toFixed(2)}<DTASOF>20260131120000</LEDGERBAL>`, '</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>');
  const content = lines.join('\n');
  const file = `bank-export-${acct}-${i}.${isQfx ? 'qfx' : 'ofx'}`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_ofx_${i}`, 'ofx', file, 'application/x-ofx', `Bank ${isQfx ? 'QFX' : 'OFX'} export — acct ${acct} (${txns.length} txns)`, content);
}

function makeMt940(i) {
  const acct = ['021000021/0001231234', '021000021/8842009'][i % 2];
  const { txns, closing, opening } = bankTxns(100 + i, 14 + (i % 10));
  const lines = [`:20:STMT${String(2026000 + i)}`, `:25:${acct}`, `:28C:${String(100 + i)}/001`,
    `:60F:C260101USD${opening.toFixed(2).replace('.', ',')}`];
  for (const t of txns) {
    lines.push(`:61:26${t.mm}${t.dd}${t.mm}${t.dd}${t.debit ? 'D' : 'C'}${t.amt.toFixed(2).replace('.', ',')}NTRFNONREF//${t.fitid}`);
    lines.push(`:86:${t.m.toUpperCase()} ${t.debit ? 'PAYMENT' : 'DEPOSIT'}`);
  }
  lines.push(`:62F:C260131USD${closing.toFixed(2).replace('.', ',')}`);
  const content = lines.join('\n');
  const file = `statement-mt940-${i}.sta`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_mt940_${i}`, 'mt940', file, 'text/plain', `MT940 SWIFT statement — ${acct} (${txns.length} entries)`, content);
}

function makeCamt(i) {
  const acct = ['0001231234', '8842009'][i % 2];
  const { txns, closing, opening } = bankTxns(200 + i, 12 + (i % 8));
  const entries = txns.map((t) => `      <Ntry><Amt Ccy="USD">${t.amt.toFixed(2)}</Amt><CdtDbtInd>${t.debit ? 'DBIT' : 'CRDT'}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-${t.mm}-${t.dd}</Dt></BookgDt><NtryDtls><TxDtls><RmtInf><Ustrd>${escXml(t.m)} ${t.debit ? 'payment' : 'deposit'}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`).join('\n');
  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02">',
    '  <BkToCstmrStmt><GrpHdr><MsgId>CAMT' + String(2026000 + i) + '</MsgId><CreDtTm>2026-06-01T12:00:00</CreDtTm></GrpHdr>',
    '    <Stmt><Id>STMT-' + i + '</Id><Acct><Id><Othr><Id>' + acct + '</Id></Othr></Id><Ccy>USD</Ccy></Acct>',
    `      <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="USD">${opening.toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-01-01</Dt></Dt></Bal>`,
    `      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="USD">${closing.toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-01-31</Dt></Dt></Bal>`,
    entries, '    </Stmt></BkToCstmrStmt></Document>',
  ].join('\n');
  const file = `statement-camt053-${acct}-${i}.xml`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_camt_${i}`, 'camt', file, 'application/xml', `ISO 20022 camt.053 statement — acct ${acct} (${txns.length} entries)`, content);
}

function makeEdi810(i) {
  const cust = CUSTOMERS[i % CUSTOMERS.length];
  const invNo = String(810001 + i);
  const lines2 = LINE_ITEMS.slice(0, 2 + (i % 3));
  let total = 0;
  const segs = ['ISA*00*          *00*          *ZZ*NORTHWIND      *ZZ*' + cust[0].toUpperCase().replace(/[^A-Z]/g, '').padEnd(15).slice(0, 15) + '*260103*1200*U*00401*00000000' + i + '*0*P*>~',
    'GS*IN*NORTHWIND*' + cust[0].toUpperCase().replace(/[^A-Z]/g, '') + '*20260103*1200*' + i + '*X*004010~',
    'ST*810*' + String(1000 + i) + '~', `BIG*20260103*${invNo}*20260101*PO-${4000 + i}~`,
    'N1*ST*' + cust[0] + '~'];
  lines2.forEach((li, k) => { const qty = 1 + ((i + k) % 4); const amt = qty * li[2]; total += amt; segs.push(`IT1*${k + 1}*${qty}*${li[1].toUpperCase()}*${li[2].toFixed(2)}**CB*${li[0].slice(0, 20)}~`); });
  segs.push(`TDS*${(total * 100).toFixed(0)}~`, `CTT*${lines2.length}~`, 'SE*' + (segs.length + 2) + '*' + String(1000 + i) + '~', 'GE*1*' + i + '~', 'IEA*1*00000000' + i + '~');
  const content = segs.join('\n');
  const file = `edi-810-invoice-${invNo}.edi`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_edi_${i}`, 'edi', file, 'application/edi-x12', `EDI X12 810 invoice ${invNo} — ${cust[0]} — ${money(total)}`, `EDI X12 810 (invoice) for ${cust[0]}, total ${money(total)}:\n${content}`);
}

function makeIif(i) {
  const rows = ['!TRNS\tTRNSTYPE\tDATE\tACCNT\tNAME\tCLASS\tAMOUNT\tDOCNUM\tMEMO',
    '!SPL\tTRNSTYPE\tDATE\tACCNT\tNAME\tCLASS\tAMOUNT\tDOCNUM\tMEMO', '!ENDTRNS'];
  const rnd = lcg(5000 + i);
  for (let k = 0; k < 8 + (i % 6); k++) {
    const cust = CUSTOMERS[(i + k) % CUSTOMERS.length];
    const amt = (500 + Math.floor(rnd() * 8000)).toFixed(2);
    const date = `2026-0${1 + (k % 6)}-${String(1 + (k % 27)).padStart(2, '0')}`;
    rows.push(`TRNS\tINVOICE\t${date}\tAccounts Receivable\t${cust[0]}\t\t${amt}\tINV-${2001 + k}\tConsulting`);
    rows.push(`SPL\tINVOICE\t${date}\tConsulting Income\t${cust[0]}\t\t-${amt}\tINV-${2001 + k}\tConsulting`);
    rows.push('ENDTRNS');
  }
  const content = rows.join('\n');
  const file = `quickbooks-export-${i}.iif`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_iif_${i}`, 'iif', file, 'text/plain', `QuickBooks IIF export (${8 + (i % 6)} invoices)`, content);
}

// ── MORE GENERAL KINDS — rtf / sql / har / mbox / svg (all text, readable) ────
function makeRtf(i) {
  const titles = ['Policy Memo', 'Engagement Letter', 'Meeting Notes', 'One-Pager'];
  const title = titles[i % titles.length];
  const body = (DOCX_BODIES[title] || DOCX_BODIES['Policy Memo']);
  const content = `{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\fnil Helvetica;}}\n\\f0\\fs28{\\b ${title}}\\par\n\\fs20 ${COMPANY} \\'b7 Confidential \\'b7 2026\\par\\par\n` +
    body.map((p) => p.replace(/[\\{}]/g, '\\$&') + '\\par').join('\n') + '\n}';
  const plain = [title, `${COMPANY} · Confidential · 2026`, ...body].join('\n');
  const file = `rtf-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${i}.rtf`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_rtf_${i}`, 'rtf', file, 'application/rtf', title, plain);
}

function makeSql(i) {
  const rnd = lcg(5500 + i);
  const lines = ['-- Northwind Trading Co — database export 2026-06-01', '-- schema: public', '',
    'CREATE TABLE customers (id serial PRIMARY KEY, name text, email text, created_at date);',
    'CREATE TABLE invoices (id text PRIMARY KEY, customer_id int, amount numeric, status text, due_date date);', ''];
  CUSTOMERS.forEach((c, k) => lines.push(`INSERT INTO customers (id,name,email,created_at) VALUES (${k + 1},'${c[0].replace(/'/g, "''")}','${c[2]}','2026-0${1 + (k % 6)}-01');`));
  lines.push('');
  for (let k = 0; k < 10 + i * 4; k++) lines.push(`INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-${2001 + k}',${1 + (k % CUSTOMERS.length)},${(500 + Math.floor(rnd() * 9000)).toFixed(2)},'${['paid', 'open', 'overdue'][k % 3]}','2026-0${1 + (k % 6)}-${String(1 + (k % 27)).padStart(2, '0')}');`);
  const content = lines.join('\n');
  const file = `db-export-${i}.sql`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_sql_${i}`, 'sql', file, 'application/sql', `SQL dump (customers + ${10 + i * 4} invoices)`, content);
}

function makeHar(i) {
  const rnd = lcg(5800 + i);
  const paths = ['/v1/invoices', '/v1/customers', '/v1/transactions', '/v1/webhooks', '/health'];
  const entries = [];
  for (let k = 0; k < 12 + i * 6; k++) {
    const status = [200, 200, 201, 404, 500][k % 5];
    entries.push({ startedDateTime: `2026-06-01T12:${String(k % 60).padStart(2, '0')}:00.000Z`, time: Math.floor(rnd() * 600),
      request: { method: ['GET', 'POST'][k % 2], url: `https://api.northwind.example${paths[k % paths.length]}`, httpVersion: 'HTTP/2', headers: [{ name: 'authorization', value: 'Bearer ***' }] },
      response: { status, statusText: status === 200 ? 'OK' : status === 404 ? 'Not Found' : 'Error', httpVersion: 'HTTP/2', content: { size: Math.floor(rnd() * 4000), mimeType: 'application/json' } } });
  }
  const obj = { log: { version: '1.2', creator: { name: 'Northwind DevTools', version: '1.0' }, entries } };
  const content = JSON.stringify(obj, null, 2);
  const file = `network-capture-${i}.har`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_har_${i}`, 'har', file, 'application/json', `HAR network capture (${entries.length} requests)`, `HAR capture — ${entries.length} requests to api.northwind.example.\n${content}`);
}

function makeMbox(i) {
  const msgs = EML_SPECS.map((e, k) => [
    `From ${e.from} ${['Mon', 'Tue', 'Wed', 'Thu'][k % 4]} Jun 0${1 + k} 09:0${k} 2026`,
    `From: ${e.from}`, `To: ${e.to}`, `Subject: ${e.subj}`, `Date: ${e.date}`, '', ...e.body, '',
  ].join('\n')).join('\n');
  const content = msgs;
  const file = `mailbox-archive-${i}.mbox`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_mbox_${i}`, 'mbox', file, 'application/mbox', `Mailbox archive (${EML_SPECS.length} messages)`, content);
}

function makeSvg(i) {
  const specs = [['Revenue by Month', ['Jan 42K', 'Feb 51K', 'Mar 58K', 'Apr 63K', 'May 71K', 'Jun 80K']],
    ['Headcount by Team', ['Eng 16', 'Sales 8', 'Success 6', 'Ops 4', 'G&A 4']],
    ['Pipeline by Stage', ['Prospect 1.2M', 'Qualified 800K', 'Proposal 540K', 'Closed 320K']]];
  const [title, rows] = specs[i % specs.length];
  const bars = rows.map((r, k) => `  <rect x="${40 + k * 110}" y="${260 - (k + 2) * 22}" width="80" height="${(k + 2) * 22}" fill="#3355cc"/>\n  <text x="${40 + k * 110}" y="285" font-size="13">${escXml(r)}</text>`).join('\n');
  const content = ['<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="320">',
    `  <text x="20" y="30" font-size="22" font-weight="bold">${escXml(title)}</text>`,
    `  <text x="20" y="50" font-size="12" fill="#666">${COMPANY} · 2026</text>`, bars, '</svg>'].join('\n');
  const file = `chart-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${i}.svg`;
  writeFileSync(path.join(OUT_DIR, file), content);
  record(`doc_svg_${i}`, 'svg', file, 'image/svg+xml', `${title} (SVG chart)`, [title, `${COMPANY} · 2026`, ...rows].join('\n'));
}

// ── SIZE LADDER — deliberately HUGE files so "files of each size" is real ──────
// These prove the textTruncated path (a read returns the head + a narrow-it note).
function makeHugeFiles() {
  // huge CSV (~200k rows)
  const rows = ['date,description,category,amount,balance'];
  let bal = 1_000_000;
  const rnd = lcg(9001);
  for (let r = 0; r < 200_000; r++) { const amt = Math.round((5 + rnd() * 6000) * 100) / 100; const out = rnd() > 0.4; bal += out ? -amt : amt; rows.push(`2026-${String(1 + (r % 12)).padStart(2, '0')}-${String(1 + (r % 27)).padStart(2, '0')},${MERCHANTS[r % MERCHANTS.length]} ${out ? 'payment' : 'deposit'},${['Software', 'Travel', 'Payroll', 'Marketing', 'Income'][r % 5]},${out ? '-' : ''}${amt.toFixed(2)},${bal.toFixed(2)}`); }
  const csv = rows.join('\n');
  writeFileSync(path.join(OUT_DIR, 'huge-transactions-200k.csv'), csv);
  record('doc_huge_csv', 'csv', 'huge-transactions-200k.csv', 'text/csv', `huge transactions export (200,000 rows)`, `huge transactions export — 200000 rows\n${csv}`);
  // huge JSON (~80k records)
  const recs = [];
  const r2 = lcg(9002);
  for (let r = 0; r < 80_000; r++) recs.push({ id: idToken('evt_', r, 10), ts: `2026-${String(1 + (r % 12)).padStart(2, '0')}-01T12:00:00Z`, type: ['create', 'update', 'delete', 'sync'][r % 4], amount: Math.floor(r2() * 100000) / 100, ok: r % 9 !== 0 });
  const jsonStr = JSON.stringify({ kind: 'event-stream', count: recs.length, records: recs }, null, 2);
  writeFileSync(path.join(OUT_DIR, 'huge-event-stream-80k.json'), jsonStr);
  record('doc_huge_json', 'json', 'huge-event-stream-80k.json', 'application/json', `huge event stream (80,000 records)`, `event-stream export — 80000 records. Fields: id, ts, type, amount, ok.\n${jsonStr.slice(0, 4000)}`);
  // huge LOG (~300k lines)
  const log = [];
  const r3 = lcg(9003);
  const lv = ['INFO', 'DEBUG', 'WARN', 'ERROR'];
  for (let l = 0; l < 300_000; l++) log.push(`2026-06-01T${String(l % 24).padStart(2, '0')}:${String(l % 60).padStart(2, '0')}:${String(l % 60).padStart(2, '0')}.${String(l % 1000).padStart(3, '0')}Z ${lv[l % 4]} [req=${idToken('', l, 8)}] handler done in ${Math.floor(r3() * 800)}ms status=${[200, 200, 201, 404, 500][l % 5]}`);
  const logStr = log.join('\n');
  writeFileSync(path.join(OUT_DIR, 'huge-server-300k.log'), logStr);
  record('doc_huge_log', 'text', 'huge-server-300k.log', 'text/plain', `huge server log (300,000 lines)`, logStr);
}

// ── run ───────────────────────────────────────────────────────────────────────
async function main() {
  if (existsSync(OUT_DIR)) rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });
  console.log('Generating mock documents →', OUT_DIR);
  // Office / finance docs (heavier volume on the cheap text-bearing kinds).
  for (let i = 0; i < 30; i++) await makeInvoice(i);
  for (let i = 0; i < 16; i++) await makeReceiptPdf(i);
  for (let i = 0; i < 12; i++) makeReceiptScan(i);
  for (let i = 0; i < 12; i++) await makeStatement(i);
  for (let i = 0; i < 14; i++) await makeContract(i);
  for (let i = 0; i < 12; i++) await makeDoc(i);
  for (let i = 0; i < 10; i++) await makeSpreadsheet(i);
  for (let i = 0; i < 5; i++) await makeDeck(i);               // heavy (14 MB ea) — keep modest
  for (let i = 0; i < 12; i++) makeImage(i);
  for (let i = 0; i < 10; i++) makeCsv(i);
  for (let i = 0; i < AUDIO_SPECS.length; i++) makeAudio(i);   // audio/wav (voice kinds)
  for (let i = 0; i < 8; i++) await makeArchive(i);            // zip (dev/infra exports)
  for (let i = 0; i < 10; i++) await makeDocx(i);              // docx (drive/gmail)
  for (let i = 0; i < 10; i++) makeJson(i);                    // json (api/webhook exports)
  for (let i = 0; i < 10; i++) makeText(i);                    // txt/md/html/log
  for (let i = 0; i < 4; i++) await makeReport(i);             // large multi-page pdf — keep modest
  for (let i = 0; i < 4; i++) makeBigImage(i);                 // hi-res png — keep modest
  // Real kinds — "files from each kind and size" (all text-bearing, deterministic).
  for (let i = 0; i < 10; i++) makeEml(i);                     // .eml  RFC-822 emails
  for (let i = 0; i < 6; i++) makeIcs(i);                      // .ics  calendar invites
  for (let i = 0; i < 10; i++) makeVcf(i);                     // .vcf  contact cards
  for (let i = 0; i < 8; i++) makeXmlInvoice(i);               // .xml  UBL e-invoices
  for (let i = 0; i < 6; i++) makeTsv(i);                      // .tsv  warehouse exports
  for (let i = 0; i < 6; i++) makeYaml(i);                     // .yaml deploy/config
  // Finance interchange — what an SMB finance agent actually imports/exports.
  for (let i = 0; i < 8; i++) makeOfx(i);                      // .ofx/.qfx  bank/CC downloads
  for (let i = 0; i < 6; i++) makeMt940(i);                    // .sta  SWIFT MT940 statements
  for (let i = 0; i < 6; i++) makeCamt(i);                     // .xml  ISO 20022 camt.053
  for (let i = 0; i < 6; i++) makeEdi810(i);                   // .edi  EDI X12 810 invoices
  for (let i = 0; i < 5; i++) makeIif(i);                      // .iif  QuickBooks exports
  // More general kinds.
  for (let i = 0; i < 6; i++) makeRtf(i);                      // .rtf  rich-text docs
  for (let i = 0; i < 5; i++) makeSql(i);                      // .sql  db dumps
  for (let i = 0; i < 5; i++) makeHar(i);                      // .har  network captures
  for (let i = 0; i < 3; i++) makeMbox(i);                     // .mbox mailbox archives
  for (let i = 0; i < 6; i++) makeSvg(i);                      // .svg  charts (text)
  makeHugeFiles();                                             // deliberately HUGE (size ladder)
  manifest.sort((a, b) => a.documentId.localeCompare(b.documentId));
  writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const total = manifest.reduce((s, m) => s + m.sizeBytes, 0);
  const byCat = {};
  const bytesByCat = {};
  for (const m of manifest) { byCat[m.category] = (byCat[m.category] || 0) + 1; bytesByCat[m.category] = (bytesByCat[m.category] || 0) + m.sizeBytes; }
  console.log(`Wrote ${manifest.length} documents, ${(total / 1e6).toFixed(1)} MB total`);
  for (const c of Object.keys(byCat).sort()) console.log(`  ${c.padEnd(12)} ${String(byCat[c]).padStart(3)} files  ${(bytesByCat[c] / 1e6).toFixed(1)} MB`);
}
main().catch((e) => { console.error(e); process.exit(1); });
