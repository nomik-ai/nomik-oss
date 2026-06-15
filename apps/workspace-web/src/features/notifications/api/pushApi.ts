// NOTIFICATION-ENGINE — typed client over the accounts-api push-device routes
// (/v1/me/push-*). Identity-scoped: a device belongs to the user, so these are NOT
// workspace-scoped (the X-Workspace-Id withAuth stamps is harmless — accounts-api
// ignores it). Auth rides the httpOnly cookie via the global fetchAuthed shim, same
// as notificationsApi.

import { withAuth } from '@/shared/api/auth-headers'
import { runtimeConfig } from '@/lib/runtimeConfig'

const ACCOUNTS = runtimeConfig.accountsApiUrl

async function unwrap<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.success) {
    throw new Error(body?.detail || body?.title || `HTTP ${res.status}`)
  }
  return body.data as T
}

export interface PushConfig {
  vapidPublicKey: string | null
  enabled: boolean
}

export interface PushDeviceView {
  id: string
  kind: 'web' | 'ios' | 'android'
  label: string | null
  createdAt: string
  lastSeenAt: string
  lastSuccessAt: string | null
}

export const pushApi = {
  config: async (): Promise<PushConfig> => {
    const res = await fetch(`${ACCOUNTS}/v1/me/push-config`, { headers: withAuth() })
    return unwrap<PushConfig>(res)
  },

  list: async (): Promise<PushDeviceView[]> => {
    const res = await fetch(`${ACCOUNTS}/v1/me/push-devices`, { headers: withAuth() })
    return unwrap<{ devices: PushDeviceView[] }>(res).then((d) => d.devices)
  },

  register: async (
    sub: { endpoint: string; keys: { p256dh: string; auth: string } },
    label?: string,
  ): Promise<{ id: string }> => {
    const res = await fetch(`${ACCOUNTS}/v1/me/push-devices`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ endpoint: sub.endpoint, keys: sub.keys, kind: 'web', label }),
    })
    return unwrap<{ id: string }>(res)
  },

  unsubscribe: async (endpoint: string): Promise<void> => {
    await fetch(`${ACCOUNTS}/v1/me/push-devices/unsubscribe`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ endpoint }),
    })
  },

  remove: async (id: string): Promise<void> => {
    await fetch(`${ACCOUNTS}/v1/me/push-devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: withAuth(),
    })
  },
}
