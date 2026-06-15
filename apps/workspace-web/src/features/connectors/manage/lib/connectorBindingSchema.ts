// A connector binding described for the shared resource-view kit. The Connected row only showed kind +
// auth + a validated timestamp; the detail peek surfaces the full picture — scope, tier, detected model,
// and the last-used/connected activity — read-only (revoke + re-auth stay their own governed flows).
import type { ResourceSchema } from '@/shared/resource-view'
import type { ConnectorBinding } from '../api/connectionsApi'

// Friendly labels (mirrors ConnectionRow's maps — kept local; the row's are not exported).
const KIND_LABEL: Record<string, string> = {
  anthropic: 'Anthropic Claude', openai: 'OpenAI', google: 'Google Gemini',
  google_workspace: 'Google Workspace', stripe: 'Stripe', slack: 'Slack', github: 'GitHub',
}
const AUTH_MODE_LABEL: Record<string, string> = {
  oauth: 'OAuth', api_key: 'API key', inbound_webhook: 'Webhook', subscription: 'Subscription',
  wif: 'Federation', wif_admin_minted: 'Admin-minted', vertex_wif: 'Vertex federation', google_dwd: 'Company-wide',
}
const titleize = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

export function connectorBindingSchema(): ResourceSchema<ConnectorBinding> {
  return {
    getId: (b) => b.id,
    getTitle: (b) => KIND_LABEL[b.kind] ?? titleize(b.kind),
    getValue: (b, f) => {
      switch (f.key) {
        case 'kind': return KIND_LABEL[b.kind] ?? titleize(b.kind)
        case 'authMode': return AUTH_MODE_LABEL[b.authMode] ?? titleize(b.authMode)
        case 'scope': return b.boundPrincipalId ? (b.label ? `Personal · ${b.label}` : 'Personal') : 'Workspace'
        case 'model': return b.modelLabel ?? b.model ?? undefined
        default: return (b as unknown as Record<string, unknown>)[f.key]
      }
    },
    fields: [
      { key: 'kind', type: 'text', label: 'Connector' },
      { key: 'authMode', type: 'text', label: 'Auth' },
      { key: 'status', type: 'single_select', label: 'Status', options: ['pending', 'active', 'revoked', 'broken'], tones: { pending: 'secondary', active: 'success', revoked: 'outline', broken: 'destructive' } },
      { key: 'scope', type: 'text', label: 'Scope' },
      { key: 'tierDetected', type: 'text', label: 'Tier' },
      { key: 'model', type: 'text', label: 'Model' },
      { key: 'engine', type: 'text', label: 'Engine' },
      { key: 'lastValidatedAt', type: 'datetime', label: 'Last validated' },
      { key: 'lastUsedAt', type: 'datetime', label: 'Last used' },
      { key: 'createdAt', type: 'datetime', label: 'Connected' },
    ],
    sections: [
      { title: 'Connection', fields: ['kind', 'authMode', 'status', 'scope', 'tierDetected'] },
      { title: 'Model', fields: ['model', 'engine'], collapsed: true },
      { title: 'Activity', fields: ['lastValidatedAt', 'lastUsedAt', 'createdAt'] },
    ],
  }
}
