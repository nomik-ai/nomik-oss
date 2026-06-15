// Shared HTML shell + plain-text builder for every transactional email.
//
// Why not React Email: the platform package is CommonJS-only and pulled in by
// every backend service. Adding React + @react-email/* would force jsx config,
// add ~3 MB to the platform build, and force unrelated services to ship React
// in their dist. The email-safe HTML React Email renders is just table layout
// with inlined styles — that's all this builder produces, with zero deps.
//
// T5 "Full Tape Brand" — cyan workhorse on white (locked 2026-05-30).
// Email rendering quirks:
//   · Most clients won't load webfonts → Montserrat ExtraBold falls back to
//     the platform-native sans stack. Headings still read bold; just not
//     the wordmark match. This is acceptable per DESIGN_SYSTEM.md §5
//     ("Falls back to system if the font file isn't shipped — never blocks").
//   · Email backgrounds are white, so colored TEXT must use the `-ink`
//     darker shade for AA (per DESIGN_SYSTEM.md §2 / WCAG_AUDIT.md):
//       - cyan as TEXT     → BRAND.cyanInk    #0c6678 (5.8:1 on white)
//       - cyan as FILL/btn → BRAND.cyan       #22d3ee + dark text #04161a (10.2:1)
//   · color-scheme is `light only` because the dark-mode auto-invert most
//     clients apply would invert the cyan workhorse incorrectly.

export interface ButtonSpec {
  readonly label: string;
  readonly url: string;
}

export interface LayoutInput {
  readonly preheader: string;            // hidden preview text shown next to subject in most inboxes
  readonly heading: string;
  readonly paragraphs: readonly string[]; // each becomes a <p> in HTML and a paragraph in text
  readonly button?: ButtonSpec;
  readonly footerNote?: string;          // extra small print after the standard footer
}

// T5 brand palette for email — every value WCAG-audited on white (see
// WCAG_AUDIT.md). Names match the design-system Tier-2 contract so a
// future swap of these primitives propagates without renaming.
const BRAND = {
  cyan: '#22d3ee',       // --brand fill (button bg)
  cyanInk: '#0c6678',    // --brand-ink (text on white, 5.8:1)
  cyanText: '#04161a',   // --primary-foreground (dark text on cyan button, 10.2:1)
  ink: '#1a1410',        // --ink-1 (warm near-black body text on cream/white)
  muted: '#675c4e',      // --ink-3 (warm muted, 5.7:1 on cream)
  hairline: '#dcd4c4',   // --border (warm)
  canvas: '#ffffff',     // email body bg — pure white for max client compat
  panel: '#faf7f0',      // outer canvas — warm cream (--paper-150)
} as const;

// System font stack — Montserrat falls back here in clients without the woff2.
// Body always uses system; the wordmark "Nomik" inline at top picks up Montserrat
// where the client renders web fonts (mostly desktop Apple Mail, some webmail).
const FONT_STACK = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;
const DISPLAY_STACK = `'Montserrat', ${FONT_STACK}`;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function asText(input: LayoutInput): string {
  const lines: string[] = [];
  lines.push(input.heading);
  lines.push('='.repeat(input.heading.length));
  lines.push('');
  for (const p of input.paragraphs) {
    lines.push(p);
    lines.push('');
  }
  if (input.button) {
    lines.push(input.button.label + ':');
    lines.push(input.button.url);
    lines.push('');
  }
  if (input.footerNote) {
    lines.push(input.footerNote);
    lines.push('');
  }
  lines.push('— The Nomik team · nomik.ai');
  return lines.join('\n');
}

function asHtml(input: LayoutInput): string {
  const button = input.button
    ? `
      <tr>
        <td align="center" style="padding:8px 0 24px 0;">
          <a href="${escapeHtml(input.button.url)}"
             style="display:inline-block;background:${BRAND.cyan};color:${BRAND.cyanText};text-decoration:none;font-family:${FONT_STACK};font-weight:700;font-size:15px;line-height:1;padding:14px 22px;border-radius:9px;">
            ${escapeHtml(input.button.label)}
          </a>
        </td>
      </tr>
      <tr>
        <td style="padding:0 0 24px 0;font-family:${FONT_STACK};font-size:13px;line-height:1.5;color:${BRAND.muted};word-break:break-all;">
          Or paste this link into your browser:<br />
          <a href="${escapeHtml(input.button.url)}" style="color:${BRAND.cyanInk};text-decoration:underline;">${escapeHtml(input.button.url)}</a>
        </td>
      </tr>`
    : '';

  const paragraphs = input.paragraphs
    .map(
      (p) =>
        `<tr><td style="padding:0 0 16px 0;font-family:${FONT_STACK};font-size:15px;line-height:1.55;color:${BRAND.ink};">${escapeHtml(p)}</td></tr>`
    )
    .join('');

  const footerNote = input.footerNote
    ? `<tr><td style="padding:0 0 8px 0;font-family:${FONT_STACK};font-size:13px;line-height:1.55;color:${BRAND.muted};">${escapeHtml(input.footerNote)}</td></tr>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="color-scheme" content="light only" />
<meta name="supported-color-schemes" content="light only" />
<title>${escapeHtml(input.heading)}</title>
</head>
<body style="margin:0;padding:0;background:${BRAND.panel};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:${BRAND.panel};">${escapeHtml(input.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BRAND.panel};">
  <tr>
    <td align="center" style="padding:32px 16px;">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background:${BRAND.canvas};border:1px solid ${BRAND.hairline};border-radius:12px;">
        <tr>
          <td style="padding:28px 32px 0 32px;font-family:${DISPLAY_STACK};font-size:18px;font-weight:800;letter-spacing:-0.02em;color:${BRAND.ink};">
            <span style="color:${BRAND.cyanInk};">Nomik</span>
          </td>
        </tr>
        <tr>
          <td style="padding:24px 32px 0 32px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td style="padding:0 0 12px 0;font-family:${DISPLAY_STACK};font-size:22px;line-height:1.25;font-weight:800;color:${BRAND.ink};letter-spacing:-0.02em;">
                  ${escapeHtml(input.heading)}
                </td>
              </tr>
              ${paragraphs}
              ${button}
              ${footerNote}
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:8px 32px 28px 32px;border-top:1px solid ${BRAND.hairline};">
            <p style="margin:16px 0 0 0;font-family:${FONT_STACK};font-size:12px;line-height:1.5;color:${BRAND.muted};">
              Sent by Nomik · <a href="https://nomik.ai" style="color:${BRAND.muted};text-decoration:underline;">nomik.ai</a><br />
              You're getting this because of activity on your Nomik account. Transactional message — no opt-out.
            </p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

export function buildLayout(input: LayoutInput): { html: string; text: string } {
  return {
    html: asHtml(input),
    text: asText(input)
  };
}
