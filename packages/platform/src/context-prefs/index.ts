// Shared shape for a principal's cognitive context prefs (D14 autonomy dial · D44
// nudge opt-in · D45 per-workspace + optional personal default).
//
// Single source of truth consumed by accounts-api (identity.principals.context_default)
// and workspaces-api (workspace.workspace_members.context_prefs). The DB column is
// JSONB; this is the only layer that knows the shape — keeps the two services in
// lock-step without a cross-service contract drift risk.

const DETAIL = ['low', 'medium', 'high'] as const;
const ALTITUDE = ['auto', 'org', 'squad', 'task'] as const;
const MODALITY = ['skim', 'summary', 'chat'] as const;
const DIAL = ['low', 'tuned', 'high'] as const;
const DAY = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export type DetailLevel = (typeof DETAIL)[number];
export type ContextAltitude = (typeof ALTITUDE)[number];
export type ContextModality = (typeof MODALITY)[number];
export type AutonomyDial = (typeof DIAL)[number];
export type DayOfWeek = (typeof DAY)[number];

export interface QuietHours {
  start: string; // HH:MM 24h
  end: string;
  tz: string; // IANA tz
}

export interface FocusWindow {
  day: DayOfWeek;
  start: string;
  end: string;
}

export interface ContextPrefs {
  detail_level?: DetailLevel;
  altitude?: ContextAltitude;
  modality?: ContextModality;
  quiet_hours?: QuietHours[];
  focus_windows?: FocusWindow[];
  autonomy_dial?: AutonomyDial; // D14
  nudges_opt_in?: boolean; // D44 — pull-default; push only when opted in
}

export interface ValidationError {
  field: string;
  message: string;
  code: string;
  value?: unknown;
}

export type ValidationResult =
  | { ok: true; value: ContextPrefs }
  | { ok: false; errors: ValidationError[] };

const ALLOWED_KEYS: ReadonlySet<keyof ContextPrefs> = new Set([
  'detail_level',
  'altitude',
  'modality',
  'quiet_hours',
  'focus_windows',
  'autonomy_dial',
  'nudges_opt_in'
] as const);

function pushEnum<T extends string>(
  errors: ValidationError[],
  field: string,
  value: unknown,
  allowed: readonly T[]
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    errors.push({
      field,
      message: `${field} must be one of: ${allowed.join(', ')}`,
      code: 'INVALID_VALUE',
      value
    });
    return undefined;
  }
  return value as T;
}

function pushTimeWindow(
  errors: ValidationError[],
  field: string,
  row: any,
  needsTz: boolean,
  needsDay: boolean
): { start: string; end: string; tz?: string; day?: string } | undefined {
  if (row === null || typeof row !== 'object') {
    errors.push({ field, message: `${field} must be an object`, code: 'INVALID_VALUE', value: row });
    return undefined;
  }
  let bad = false;
  if (typeof row.start !== 'string' || !HHMM.test(row.start)) {
    errors.push({ field: `${field}.start`, message: 'start must be HH:MM (24h)', code: 'INVALID_VALUE', value: row.start });
    bad = true;
  }
  if (typeof row.end !== 'string' || !HHMM.test(row.end)) {
    errors.push({ field: `${field}.end`, message: 'end must be HH:MM (24h)', code: 'INVALID_VALUE', value: row.end });
    bad = true;
  }
  if (needsTz && typeof row.tz !== 'string') {
    errors.push({ field: `${field}.tz`, message: 'tz (IANA) is required', code: 'REQUIRED' });
    bad = true;
  }
  if (needsDay && !DAY.includes(row.day)) {
    errors.push({ field: `${field}.day`, message: `day must be one of: ${DAY.join(', ')}`, code: 'INVALID_VALUE', value: row.day });
    bad = true;
  }
  if (bad) return undefined;
  return needsTz ? { start: row.start, end: row.end, tz: row.tz } : { start: row.start, end: row.end, day: row.day };
}

// Validate + normalize a context-prefs JSON payload. Empty object is valid (= "use
// system defaults"). Unknown keys are rejected — explicit shape, no silent drift.
export function validateContextPrefs(input: unknown): ValidationResult {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [{ field: '', message: 'must be a JSON object', code: 'INVALID_VALUE', value: input }] };
  }
  const errors: ValidationError[] = [];
  const raw = input as Record<string, unknown>;

  for (const k of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(k as keyof ContextPrefs)) {
      errors.push({ field: k, message: `unknown field '${k}'`, code: 'UNKNOWN_FIELD' });
    }
  }

  const out: ContextPrefs = {};
  const detail = pushEnum(errors, 'detail_level', raw.detail_level, DETAIL);
  if (detail) out.detail_level = detail;
  const altitude = pushEnum(errors, 'altitude', raw.altitude, ALTITUDE);
  if (altitude) out.altitude = altitude;
  const modality = pushEnum(errors, 'modality', raw.modality, MODALITY);
  if (modality) out.modality = modality;
  const dial = pushEnum(errors, 'autonomy_dial', raw.autonomy_dial, DIAL);
  if (dial) out.autonomy_dial = dial;

  if (raw.nudges_opt_in !== undefined) {
    if (typeof raw.nudges_opt_in !== 'boolean') {
      errors.push({ field: 'nudges_opt_in', message: 'must be boolean', code: 'INVALID_VALUE', value: raw.nudges_opt_in });
    } else {
      out.nudges_opt_in = raw.nudges_opt_in;
    }
  }

  if (raw.quiet_hours !== undefined) {
    if (!Array.isArray(raw.quiet_hours)) {
      errors.push({ field: 'quiet_hours', message: 'must be an array', code: 'INVALID_VALUE', value: raw.quiet_hours });
    } else {
      const qs: QuietHours[] = [];
      raw.quiet_hours.forEach((row, i) => {
        const w = pushTimeWindow(errors, `quiet_hours[${i}]`, row, true, false);
        if (w) qs.push({ start: w.start, end: w.end, tz: w.tz as string });
      });
      if (qs.length === raw.quiet_hours.length) out.quiet_hours = qs;
    }
  }

  if (raw.focus_windows !== undefined) {
    if (!Array.isArray(raw.focus_windows)) {
      errors.push({ field: 'focus_windows', message: 'must be an array', code: 'INVALID_VALUE', value: raw.focus_windows });
    } else {
      const fs: FocusWindow[] = [];
      raw.focus_windows.forEach((row, i) => {
        const w = pushTimeWindow(errors, `focus_windows[${i}]`, row, false, true);
        if (w) fs.push({ day: w.day as DayOfWeek, start: w.start, end: w.end });
      });
      if (fs.length === raw.focus_windows.length) out.focus_windows = fs;
    }
  }

  // Cross-field coherence (§4): nudges only when the dial opts in. dial='low' with
  // nudges_opt_in=true is contradictory — store-time rejection means the Oracle
  // never has to disambiguate at runtime.
  if (out.autonomy_dial === 'low' && out.nudges_opt_in === true) {
    errors.push({
      field: 'nudges_opt_in',
      message: "nudges_opt_in=true is incoherent with autonomy_dial='low' (§4: nudges only when the dial opts in)",
      code: 'INCOHERENT',
      value: true
    });
  }

  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}
