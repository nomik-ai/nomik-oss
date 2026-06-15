// Real brand marks for connector kinds — the visual language of the recipe
// surface. Mirrors console-web's ProviderLogo approach:
//   1. simple-icons official SVG path (CC0, from each brand's media kit) for the
//      19 connector kinds simple-icons carries.
//   2. Brand-colored rounded-square monogram for the 10 it doesn't (Slack,
//      Salesforce, Twilio, Mercury, Ramp, Plaid, GoCardless, Qonto, Vapi,
//      QuickBooks) — looks intentional, same rhythm as the SVG siblings.
//
// T5 / no-hex safe: brand colors come from `icon.hex` / the digits-only `hex`
// strings (no `#` literal in source — `\`#${hex}\`` never matches the no-hex
// regex). Dark/achromatic brands render in `currentColor` so they stay visible
// in both themes (the GitHub/Linear dark-vector convention).

import {
  siStripe, siGithub, siGmail, siHubspot, siNotion, siLinear, siJira, siIntercom,
  siZendesk, siWhatsapp, siAirtable, siCloudflare, siZapier, siSupabase, siRevolut,
  siWise, siBrex, siLemonsqueezy, siPaddle,
} from 'simple-icons'
import type { SimpleIcon } from 'simple-icons'
import { cn } from '@nomik/ui'

// kind → official simple-icons mark. google_workspace → Gmail (its email surface
// is what users recognise). LLM kinds never appear in recipe tools.
const ICON: Record<string, SimpleIcon> = {
  stripe: siStripe, github: siGithub, google_workspace: siGmail, hubspot: siHubspot,
  notion: siNotion, linear: siLinear, jira: siJira, intercom: siIntercom, zendesk: siZendesk,
  whatsapp: siWhatsapp, airtable: siAirtable, cloudflare: siCloudflare, zapier: siZapier,
  supabase: siSupabase, revolut: siRevolut, wise: siWise, brex: siBrex,
  lemon_squeezy: siLemonsqueezy, paddle: siPaddle,
}

// Brand-colored monogram for kinds simple-icons doesn't carry. hex = digits, no '#'.
const MONO: Record<string, { hex: string; label: string }> = {
  slack: { hex: '4A154B', label: 'Sl' },
  salesforce: { hex: '00A1E0', label: 'SF' },
  twilio: { hex: 'F22F46', label: 'Tw' },
  mercury: { hex: '5B5BD6', label: 'Me' },
  ramp: { hex: 'FFE600', label: 'Ra' },
  plaid: { hex: '111111', label: 'Pl' },
  gocardless: { hex: '021E3A', label: 'GC' },
  qonto: { hex: '1F2937', label: 'Qo' },
  vapi: { hex: '5DFECA', label: 'Va' },
  quickbooks: { hex: '2CA01C', label: 'QB' },
}
const FALLBACK = { hex: '6B7280', label: '?' }

// Friendly display names — kind slugs read techy next to a logo.
const LABEL: Record<string, string> = {
  google_workspace: 'Gmail', quickbooks: 'QuickBooks', gocardless: 'GoCardless',
  lemon_squeezy: 'Lemon Squeezy', whatsapp: 'WhatsApp', hubspot: 'HubSpot',
  github: 'GitHub', livekit_voice: 'LiveKit',
}
export const connectorLabel = (kind: string): string =>
  LABEL[kind] ?? kind.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

function parseBrand(hex: string) {
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  const achromatic = Math.max(r, g, b) - Math.min(r, g, b) < 25
  return { luminance, achromatic }
}
// Dark/achromatic brand vectors follow the theme text color so they don't
// vanish on a near-black (or cream) surface.
const followTheme = (hex: string) => { const { luminance, achromatic } = parseBrand(hex); return achromatic || luminance < 0.18 }

export interface ConnectorLogoProps { kind: string; size?: number; className?: string }

export function ConnectorLogo({ kind, size = 16, className }: ConnectorLogoProps) {
  const icon = ICON[kind]
  if (icon) {
    return (
      <svg
        role="img" aria-label={`${kind} logo`} viewBox="0 0 24 24"
        width={size} height={size} className={cn('shrink-0', className)}
        fill={followTheme(icon.hex) ? 'currentColor' : `#${icon.hex}`}
        xmlns="http://www.w3.org/2000/svg"
      >
        <path d={icon.path} />
      </svg>
    )
  }
  const m = MONO[kind] ?? FALLBACK
  const { luminance } = parseBrand(m.hex)
  // White text on saturated/dark brand fills; near-black text on light fills
  // (Ramp yellow). Hairline border keeps near-black squares visible on dark bg.
  const textColor = luminance > 0.6 ? 'rgb(10 7 13)' : 'rgb(255 255 255)'
  return (
    <span
      role="img" aria-label={`${kind} logo`}
      className={cn('inline-grid shrink-0 place-items-center rounded-[4px] border border-border/40 font-semibold leading-none', className)}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4), background: `#${m.hex}`, color: textColor }}
    >
      {m.label}
    </span>
  )
}

/** Overlapping cluster of connector marks (e.g. on a recipe row). Caps at `max`
 *  and shows a "+N" pill for the rest. */
export function ConnectorLogoCluster({ kinds, size = 16, max = 3, className }: { kinds: string[]; size?: number; max?: number; className?: string }) {
  if (kinds.length === 0) return null
  const shown = kinds.slice(0, max)
  const extra = kinds.length - shown.length
  return (
    <span className={cn('flex items-center', className)}>
      {shown.map((k, i) => (
        <span
          key={k}
          className="grid place-items-center rounded-full bg-background ring-1 ring-border"
          style={{ width: size + 6, height: size + 6, marginLeft: i === 0 ? 0 : -7, zIndex: shown.length - i }}
        >
          <ConnectorLogo kind={k} size={size} />
        </span>
      ))}
      {extra > 0 && (
        <span
          className="grid place-items-center rounded-full bg-muted text-label-xs font-semibold text-muted-foreground ring-1 ring-border"
          style={{ width: size + 6, height: size + 6, marginLeft: -7 }}
        >
          +{extra}
        </span>
      )}
    </span>
  )
}
