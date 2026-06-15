// 🟦 PRESENTATION — Per-connector brand logo.
//
// Hybrid render strategy:
//   1. `simple-icons` path data (CC0-licensed, from each brand's official media
//      kit) — used for every connector the package carries a glyph for. The path
//      is filled with the icon's OWN official hex (brand-accurate, and the theme-
//      adaptive contrast check below uses that same hex so dark/white brand marks
//      stay visible on either theme).
//   2. Brand-colored monogram fallback — for connectors simple-icons doesn't carry
//      (OpenAI/Slack/Salesforce/Twilio, the open-weight LLM hosts, Azure, the
//      custom kind, …). Rounded square in the design-system brandHex + white
//      initials (or an outlined currentColor square for achromatic/dark brands).
//
// All renders use a 24x24 viewBox so card layouts stay rigid. Every ConnectorKind
// resolves to an icon OR a monogram — the catalog never shows raw hex characters.
//
//   2.5. Brand favicon (real logo) — for the long tail of marketplace connectors
//        no CC0 icon set carries (LinkedIn/DocuSign/Canva/… were removed from
//        simple-icons for trademark reasons). The backend derives each connector's
//        brand domain from its API baseURL; we render that domain's favicon. It's a
//        progressive enhancement — on any load error (offline / self-hosted / unknown
//        domain) the component falls through to the monogram below.

import { useState } from 'react'
import { cn } from '@nomik/ui'
import {
  siStripe,
  siGithub,
  siAnthropic,
  siDeepseek,
  siGooglegemini,
  siHubspot,
  siNotion,
  siLinear,
  siJira,
  siIntercom,
  siZendesk,
  siWhatsapp,
  // LLM providers with an official brand glyph
  siMistralai,
  siPerplexity,
  siX,
  siOpenrouter,
  siQwen,
  siOllama,
  siMoonshotai,
  // Voice / banking / data-platform / automation brand glyphs
  siDeepgram,
  siLivekit,
  siRevolut,
  siWise,
  siBrex,
  siPaddle,
  siSupabase,
  siAirtable,
  siCloudflare,
  siZapier,
  siLemonsqueezy,
} from 'simple-icons';
import type { SimpleIcon } from 'simple-icons';
import type { ConnectorKind } from '../api/connectionsApi';
import { CONNECTOR_META } from '../catalog/meta';
import { INLINE_BRAND_GLYPHS, type BrandGlyph } from './brandGlyphs';

// kind → simple-icons entry. Anything not here uses the monogram fallback.
const KIND_TO_ICON: Partial<Record<ConnectorKind, SimpleIcon>> = {
  stripe: siStripe,
  github: siGithub,
  // ── LLM providers ──────────────────────────────────────────────────────────
  anthropic: siAnthropic,
  deepseek: siDeepseek,
  google: siGooglegemini, // the `google` kind is Google Gemini → Gemini glyph
  mistral: siMistralai,
  perplexity: siPerplexity,
  xai: siX, // Grok ships under the xAI / X brand
  openrouter: siOpenrouter,
  qwen: siQwen,
  moonshot: siMoonshotai, // Kimi
  self_hosted: siOllama, // BYO OpenAI-compatible server (Ollama/vLLM/LM Studio)
  // ── Marketplace / voice / banking / data / automation ──────────────────────
  hubspot: siHubspot,
  notion: siNotion,
  linear: siLinear,
  jira: siJira,
  intercom: siIntercom,
  zendesk: siZendesk,
  whatsapp: siWhatsapp,
  deepgram: siDeepgram,
  livekit_voice: siLivekit,
  revolut: siRevolut,
  wise: siWise,
  brex: siBrex,
  paddle: siPaddle,
  supabase: siSupabase,
  airtable: siAirtable,
  cloudflare: siCloudflare,
  zapier: siZapier,
  lemon_squeezy: siLemonsqueezy,
};

// Monogram glyphs for kinds simple-icons doesn't carry. One-or-two-letter
// abbreviations that read at a glance even at 24px (the catalog card size).
// Kept distinct so no two adjacent brands collide.
const KIND_TO_MONOGRAM: Partial<Record<ConnectorKind, string>> = {
  // LLM providers no CC0 icon set carries — clean brand-colored monograms (a
  // hand-faked logo would be WRONG, which is worse than an honest initial).
  // (Groq + Cerebras now use their real marks via brandGlyphs.)
  together: 'TG',
  fireworks: 'FW',
  deepinfra: 'DI',
  zai: 'Z', // GLM
  custom_llm: 'CL',
  // Messaging / voice (OpenAI + Slack now use inline glyphs)
  salesforce: 'SF',
  twilio: 'T',
  vapi: 'V',
  cartesia: 'CA',
  google_workspace: 'W',
  // Banking / payments
  qonto: 'Q',
  mercury: 'M',
  ramp: 'R',
  plaid: 'P',
  gocardless: 'GC',
};

/** Parse a 6-char hex string (no #) → {r, g, b, luminance, achromatic?}. */
function parseBrandColor(hex: string): { r: number; g: number; b: number; luminance: number; achromatic: boolean } {
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  // sRGB relative luminance (Rec.601 / WCAG approximation).
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  // Achromatic = R/G/B channels within 25 of each other (black, white, greys).
  const achromatic = Math.max(r, g, b) - Math.min(r, g, b) < 25;
  return { r, g, b, luminance, achromatic };
}

/** Decide whether to render in the brand color or `currentColor` (theme-
 *  adaptive). True (= use currentColor) for achromatic brands (black/white/grey:
 *  GitHub, OpenAI, X, Ollama, Brex) and very-dark brands (luminance < 0.2) and
 *  very-light brands (luminance > 0.85: a white/near-white mark would vanish on a
 *  light card). These follow currentColor so they stay visible on either theme —
 *  the same trick GitHub/Linear/Vercel use for their dark/white brand vectors. */
function shouldFollowTheme(hex: string): boolean {
  const { luminance, achromatic } = parseBrandColor(hex);
  return achromatic || luminance < 0.2 || luminance > 0.85;
}

export interface ProviderLogoProps {
  kind: ConnectorKind;
  /** Pixel size (both width + height). Default 24. */
  size?: number;
  /** Force render in `currentColor` regardless of brand color — useful when
   *  the logo sits inside an already-tinted surface (e.g., a brand-colored
   *  button hover state). Default false (auto-detect contrast). */
  mono?: boolean;
  /** Brand domain (from the catalog row) — when no curated glyph carries this
   *  kind, we render this domain's favicon as the real logo. Falls through to a
   *  monogram on any load error. */
  domain?: string | null;
  /** Accessible label (e.g. the connector's display name). Defaults to the kind. */
  label?: string;
  className?: string;
}

/** Real brand logo via a favicon service — covers the long tail of connectors no
 *  CC0 icon set carries. Centralised so the provider is a one-line swap. Returns a
 *  clean normalised PNG for any domain; the caller falls back to a monogram on error. */
function faviconUrl(domain: string, size: number): string {
  const px = size <= 18 ? 32 : 64; // serve 2× the card size for crisp HiDPI rendering
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${px}`;
}

export function ProviderLogo({ kind, size = 24, mono = false, domain, label, className }: ProviderLogoProps) {
  // Favicon load failures fall through to the monogram (one flag per card instance).
  const [faviconFailed, setFaviconFailed] = useState(false);
  // Resolve a real brand glyph: simple-icons first, then a curated inline path
  // (OpenAI/Slack — brands simple-icons doesn't carry). Both share { path, hex }.
  const si = KIND_TO_ICON[kind];
  const glyph: BrandGlyph | undefined = si
    ? { path: si.path, hex: si.hex }
    : INLINE_BRAND_GLYPHS[kind];
  const meta = CONNECTOR_META[kind];
  // Tolerate a catalog kind with no frontend metadata yet (a backend connector
  // shipped ahead of the FE) — fall back to a neutral grey, never crash.
  const brandHex = meta?.brandHex ?? '6B7280';
  const ariaLabel = `${label ?? kind} logo`;

  if (glyph) {
    // Filled with the glyph's OWN official hex (accurate across every theme; the
    // contrast check uses that hex so black/white marks adapt).
    const useCurrentColor = mono || shouldFollowTheme(glyph.hex);
    const fill = useCurrentColor ? 'currentColor' : `#${glyph.hex}`;
    return (
      <svg
        role="img"
        aria-label={ariaLabel}
        viewBox={glyph.viewBox ?? '0 0 24 24'}
        width={size}
        height={size}
        className={className}
        fill={fill}
        xmlns="http://www.w3.org/2000/svg"
      >
        <path d={glyph.path} fillRule={glyph.fillRule} clipRule={glyph.fillRule} />
      </svg>
    );
  }

  // Brand favicon — the real official logo for connectors no curated glyph
  // carries. Lazy + async so a 700-card grid doesn't block paint; on any load
  // error we drop to the monogram below.
  if (domain && !faviconFailed) {
    return (
      <img
        src={faviconUrl(domain, size)}
        alt={ariaLabel}
        width={size}
        height={size}
        loading="lazy"
        decoding="async"
        className={cn('rounded-[5px] object-contain', className)}
        onError={() => setFaviconFailed(true)}
      />
    );
  }

  // Monogram fallback — design-system brandHex square + initial(s).
  //   - Chromatic brand: brand-color filled square + white text (contrasts on
  //     either theme since the square contrasts with the parent surface).
  //   - Achromatic / very-dark / very-light brand: outlined square in
  //     currentColor + currentColor text (theme-adaptive).
  const useCurrentColor = mono || shouldFollowTheme(brandHex);
  const text = KIND_TO_MONOGRAM[kind] ?? brandHex.slice(0, 2).toUpperCase();
  const fontSize = text.length > 1 ? size * 0.42 : size * 0.55;
  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect
        width="24"
        height="24"
        rx="5"
        fill={useCurrentColor ? 'transparent' : `#${brandHex}`}
        stroke={useCurrentColor ? 'currentColor' : 'none'}
        strokeWidth={useCurrentColor ? '1.5' : '0'}
      />
      <text
        x="12"
        y="12"
        textAnchor="middle"
        dominantBaseline="central"
        fontFamily="ui-sans-serif, system-ui, -apple-system, sans-serif"
        fontWeight="700"
        fontSize={fontSize}
        fill={useCurrentColor ? 'currentColor' : 'var(--background)'}
      >
        {text}
      </text>
    </svg>
  );
}
