// 🟡 INFRASTRUCTURE — Body-snippet redaction for log lines.
//
// Replaces the bare `body: body.slice(0, 240)` pattern at reconciler /
// OracleAutoStart warn-sites. Upstream HTTP responses can be HTML (CF 502
// pages with embedded newlines), JSON-as-text bodies that happen to
// contain a bearer token, or vault refs embedded in field values. Caller
// passes the raw body; this returns a regex-scrubbed, length-capped
// string safe to drop into a structured log line.
//
// SECRET_PATTERN is verbatim from services/runtime-api/src/instrument.ts:13
// (the Sentry beforeSend regex). When the platform Sentry module lands,
// the two copies merge.

const SECRET_PATTERN = /(sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|vault:\/\/[^\s"']+|Bearer[ \t]+[A-Za-z0-9._~+/=-]+|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{60,}|gh[ousr]_[A-Za-z0-9]{30,}|xox[bopas]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;

const DEFAULT_MAX_LEN = 256;

/** Stringify the body, redact known secret patterns, then cap to `maxLen`
 *  characters. Always returns a string — `null` / `undefined` collapse to
 *  empty so the caller can shape a uniform log object without conditional
 *  logic on either side. */
export function redactBody(body: unknown, maxLen: number = DEFAULT_MAX_LEN): string {
  if (body === undefined || body === null) return '';
  const s = typeof body === 'string' ? body : safeStringify(body);
  return s.replace(SECRET_PATTERN, '[REDACTED]').slice(0, maxLen);
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
