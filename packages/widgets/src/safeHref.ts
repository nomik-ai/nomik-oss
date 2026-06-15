// Widget block href/url values are authored by agents (and by connectors relaying external data) — i.e.
// UNTRUSTED. A value must only become a clickable `<a href>` when its scheme is allowlisted; a
// `javascript:`/`data:`/`vbscript:` value must NEVER be rendered as a link or it is stored XSS in the
// authenticated app origin. zod's `.url()` ACCEPTS `javascript:…`, so render-time guarding is mandatory
// and the schema refinement below is defense-in-depth (the MCP dispatcher validates blocks with these
// schemas before they are ever stored/rendered). Mirrors ChatMarkdown.tsx + the records isSafeHref.
import { z } from 'zod';

const SAFE_HREF_SCHEME = /^(https?:|mailto:|tel:|#|\/)/i;

/** True iff `value` is safe to use as an `<a href>` (allowlisted scheme, or a relative/anchor path). */
export function isSafeHref(value: unknown): value is string {
  return typeof value === 'string' && SAFE_HREF_SCHEME.test(value.trim());
}

/** The value when safe to render as a link, else `undefined` — an `<a href={undefined}>` is inert
 *  (the label still renders, but it is not a navigable link and cannot execute script). */
export function safeHref(value: string | undefined | null): string | undefined {
  return isSafeHref(value) ? value : undefined;
}

/** A bare-string href that must carry an allowlisted scheme (or be relative/anchor). */
export const zSafeHref = z
  .string()
  .refine(isSafeHref, { message: 'href scheme not allowed — use http(s)/mailto/tel or a relative path' });

/** An absolute URL that must also carry a safe scheme (blocks the `javascript:` that `.url()` accepts). */
export const zSafeUrl = z
  .string()
  .url()
  .refine(isSafeHref, { message: 'url scheme not allowed — use http(s)' });
