import { useEffect, useMemo, useRef, useState } from 'react'
import type { EmbedBlock } from '@nomik/widgets/types'
import { safeHref } from '@nomik/widgets/safeHref'

// App-injected RICH renderer for the widget `embed` block. The engine ships a SAFE
// link-card fallback (it carries no framing/CSP surface, so it NEVER frames); this
// upgrades it to a SANDBOXED iframe via the BlockKitRenderer `blockViews` seam — the
// app owns the framing policy the engine deliberately refuses to hold.
//
// Two modes (both agent-supplied → untrusted), with distinct security postures:
//
//  1. `html` — INLINE agent-authored canvas (the "fully flexible" escape hatch).
//     Framed via `srcdoc` in a STRICT OPAQUE-ORIGIN sandbox: `sandbox="allow-scripts"`
//     and NOTHING else — crucially NO `allow-same-origin`. Per the HTML spec the frame
//     then runs in a UNIQUE opaque origin: scripts execute but cannot read the parent
//     DOM, the app's cookies/localStorage/sessionStorage, navigate the top frame, or
//     submit forms. Network fetches carry NO app credentials (opaque origin). This is
//     the OWASP/MDN-sanctioned way to run untrusted HTML+JS — it lifts the fixed-block
//     ceiling WITHOUT opening an XSS hole into the app origin. `html` takes precedence
//     when both fields are set.
//
//  2. `url` — EXTERNAL resource by reference. Security posture:
//     - PROVIDER ALLOW-LIST + https — only hosts on EMBED_ALLOWLIST are framed; every
//       other URL renders the safe link card instead, so a malicious/compromised agent
//       cannot frame a phishing/attacker origin inside the authenticated app.
//     - `sandbox` withholds top-navigation, downloads, pointer-lock, etc. The embed is
//       a cross-origin third party, so `allow-same-origin` grants the frame access to
//       ITS OWN origin only — never the parent app's session/storage.
//     - `referrerPolicy="no-referrer"` — the app URL never leaks to the embed.

// Trusted embed hosts (exact host or a subdomain of these registrable domains).
// Conservative by design: add a provider only when its embed surface is known-safe.
const EMBED_ALLOWLIST = [
  'figma.com',
  'youtube.com', 'youtube-nocookie.com', 'youtu.be',
  'vimeo.com', 'player.vimeo.com',
  'loom.com',
  'miro.com',
  'lookerstudio.google.com', 'datastudio.google.com', 'docs.google.com',
  'codesandbox.io', 'codepen.io', 'observablehq.com',
]

/** True only for an https URL whose host is (a subdomain of) an allow-listed
 *  provider. Anything else is rendered as a link, not framed. */
function isAllowedEmbed(url: string): boolean {
  let u: URL
  try { u = new URL(url) } catch { return false }
  if (u.protocol !== 'https:') return false
  const host = u.hostname.toLowerCase()
  return EMBED_ALLOWLIST.some((d) => host === d || host.endsWith(`.${d}`))
}

// The app's resolved theme, so the sealed canvas matches dark/light (it's a separate
// document and inherits none of the app's CSS). Resolved once per render — theme toggles
// mid-canvas are rare and a reload re-resolves.
function appColorScheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'dark'
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
}

// The HEIGHT BEACON — postMessages the document height so the host frame sizes to content
// (the standard cross-origin-iframe pattern; the sealed sandbox is preserved — postMessage
// works across opaque origins and carries only a number). `last` dedupes: it posts ONLY when
// the height actually changes, so a ResizeObserver on responsive content can't chatter or feed
// back into a loop. The host trusts beacons only from THIS iframe's contentWindow.
const CANVAS_BEACON =
  "<script>(function(){var last=-1,p=function(){try{" +
  'var h=Math.ceil(document.documentElement.scrollHeight);' +
  "if(h>0&&h!==last){last=h;parent.postMessage({__nomikCanvas:'resize',height:h},'*');}" +
  '}catch(e){}};' +
  "if(document.readyState!=='loading')p();else addEventListener('DOMContentLoaded',p);" +
  "addEventListener('load',p);if(window.ResizeObserver){try{new ResizeObserver(p)" +
  '.observe(document.documentElement);}catch(e){}}setTimeout(p,60);setTimeout(p,300);})();</script>'

// Wrap the agent's HTML into a srcdoc that runs the beacon + carries the app theme, robust to
// BOTH shapes the agent may emit:
//   - a FULL document (`<!doctype …>`/`<html>…`) — it owns its own <head>/rendering-mode, so we
//     inject the beacon NON-DESTRUCTIVELY at the end (before </body>/</html>) and never prepend
//     (prepending before the doctype would force quirks mode + reorder its scripts);
//   - a FRAGMENT — we wrap it in a proper standards-mode document (a srcdoc WITHOUT a doctype
//     renders in quirks mode) carrying the theme + sane page defaults; agent styles come after.
export function buildCanvasDoc(html: string, scheme: 'dark' | 'light'): string {
  if (/^\s*<(!doctype|html[\s>])/i.test(html)) {
    if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, () => CANVAS_BEACON + '</body>')
    if (/<\/html>/i.test(html)) return html.replace(/<\/html>/i, () => CANVAS_BEACON + '</html>')
    return html + CANVAS_BEACON
  }
  const head =
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<style>:root{color-scheme:${scheme}}html,body{margin:0;background:transparent}</style>`
  return `<!DOCTYPE html><html><head>${head}</head><body>${html}${CANVAS_BEACON}</body></html>`
}

// ── INLINE mode (`html`) — the fully-flexible agent canvas. Framed via `srcdoc` in a
// sealed opaque-origin sandbox (allow-scripts ONLY): runs untrusted HTML+JS with zero
// reach into the app origin. Sizes to its content via the height beacon (unless the agent
// pins an `aspectRatio`, which means "I want a fixed box"), and matches the app theme.
function HtmlCanvas({ block }: { block: EmbedBlock }) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [measured, setMeasured] = useState<number | null>(null)
  const fixed = Boolean(block.aspectRatio && block.aspectRatio > 0)

  useEffect(() => {
    if (fixed) return
    const onMsg = (e: MessageEvent) => {
      // Only THIS frame's beacon — not the OAuth popup, not another canvas, not a page script.
      if (e.source !== frameRef.current?.contentWindow) return
      const d = e.data as { __nomikCanvas?: string; height?: number } | null
      if (d && d.__nomikCanvas === 'resize' && typeof d.height === 'number' && d.height > 0) {
        // Clamp: floor avoids a 0-height flash; ceiling caps runaway (taller content scrolls in-frame).
        setMeasured(Math.min(Math.max(Math.ceil(d.height), 60), 1600))
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [fixed])

  // New canvas content reloads the iframe → drop the stale measured height so the previous
  // canvas's size doesn't linger during the gap before the new beacon fires.
  useEffect(() => { setMeasured(null) }, [block.html])

  const srcDoc = useMemo(() => buildCanvasDoc(block.html ?? '', appColorScheme()), [block.html])
  const title = block.title || block.provider || 'Agent canvas'
  const boxStyle = fixed
    ? { aspectRatio: String(block.aspectRatio) }
    : { height: measured ? `${measured}px` : '180px' }

  return (
    <figure className="widget-embed-html m-0 flex flex-col gap-1">
      <div className="w-full overflow-hidden rounded-md border border-border bg-surface-2" style={boxStyle}>
        <iframe
          ref={frameRef}
          srcDoc={srcDoc}
          title={title}
          className="h-full w-full border-0"
          loading="lazy"
          referrerPolicy="no-referrer"
          // OPAQUE-ORIGIN SANDBOX — allow-scripts WITHOUT allow-same-origin seals the frame:
          // no parent DOM, no app cookies/storage, no top-nav, no form POST. The height beacon
          // rides postMessage, which is allowed cross opaque origins. Do NOT add
          // allow-same-origin here — it would un-seal the box.
          sandbox="allow-scripts"
        />
      </div>
      {block.title ? <figcaption className="text-xs text-muted-foreground">{block.title}</figcaption> : null}
    </figure>
  )
}

// Cap on the inline-canvas markup — a runaway/abusive srcdoc (e.g. megabytes of data URIs) can hang
// the iframe parse even sealed. ~512KB is generous for any real hand-authored canvas; beyond it we
// show a safe tile instead of framing.
const CANVAS_MAX_CHARS = 512 * 1024

export function WidgetEmbed({ block }: { block: EmbedBlock }) {
  const allowed = useMemo(() => (block.url ? isAllowedEmbed(block.url) : false), [block.url])

  // ── INLINE mode (`html`) — the fully-flexible agent canvas (auto-sizing, theme-aware,
  // sealed). Takes precedence over `url`. Oversized markup degrades to a neutral tile.
  if (typeof block.html === 'string' && block.html.length > 0) {
    if (block.html.length > CANVAS_MAX_CHARS) {
      return (
        <div className="widget-embed flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-muted-foreground">
          <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-label-xs uppercase">canvas</span>
          <span className="flex-1 truncate">{block.title || 'Interactive content'} — too large to render inline</span>
        </div>
      )
    }
    return <HtmlCanvas block={block} />
  }

  // ── No url and no html → nothing to render. Mirror the engine's neutral tile.
  if (!block.url) {
    return (
      <div className="widget-embed flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-muted-foreground">
        <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-label-xs uppercase">embed</span>
        <span className="flex-1 truncate">{block.title || 'Embedded resource'}</span>
      </div>
    )
  }

  // Not allow-listed (or not https) → the SAFE link card, never an iframe. Visually
  // identical to the engine's built-in fallback so non-framed embeds stay coherent.
  if (!allowed) {
    let host = block.url
    try { host = new URL(block.url).host || block.url } catch { /* keep raw url */ }
    return (
      <a
        href={safeHref(block.url)}
        target="_blank"
        rel="noopener noreferrer"
        className="widget-embed flex items-center gap-2 rounded-md border border-border px-3 py-2 transition-colors hover:bg-accent"
      >
        <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-label-xs uppercase text-muted-foreground">
          {(block.provider || 'link').slice(0, 6)}
        </span>
        <span className="flex-1 truncate text-sm text-foreground">{block.title || host}</span>
        <span className="shrink-0 text-xs text-muted-foreground" aria-hidden="true">↗</span>
      </a>
    )
  }

  const aspect = block.aspectRatio && block.aspectRatio > 0 ? block.aspectRatio : 16 / 9
  const title = block.title || block.provider || 'Embedded resource'
  return (
    <figure className="widget-embed-rich m-0 flex flex-col gap-1">
      <div
        className="w-full overflow-hidden rounded-md border border-border bg-surface-2"
        style={{ aspectRatio: String(aspect) }}
      >
        <iframe
          src={block.url}
          title={title}
          className="h-full w-full border-0"
          loading="lazy"
          referrerPolicy="no-referrer"
          // Minimal grant for a cross-origin allow-listed embed: scripts + its OWN origin
          // (so the provider's player can read its own storage), and NOTHING else. Top-nav
          // is already withheld; we additionally drop allow-popups (no spawning new windows)
          // and allow-forms (no in-frame POST) so a compromised provider page can't pivot.
          sandbox="allow-scripts allow-same-origin"
          allow="fullscreen"
        />
      </div>
      {block.title ? <figcaption className="text-xs text-muted-foreground">{block.title}</figcaption> : null}
    </figure>
  )
}
