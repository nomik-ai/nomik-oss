// WS5 voice PR2 — workspace-web room-join token source.
//
// The browser needs a LiveKit AccessToken (JWT) + the SFU ws URL to join a room.
// The spec (§4.2) plans a backend endpoint on workspaces-api:
//   POST /v1/voice/rooms/:channelId/join  →  { token, url, identity, roomName }
// minting a scoped AccessToken (livekit-server-sdk) for the authed human against
// the channel's `livekit_room_name`.
//
// THAT ENDPOINT NOW EXISTS (shipped 2026-05-27, commit f550988e: RoomController
// mounts POST /v1/voice/rooms/:channelId/join and mints the AccessToken via
// livekit-server-sdk). It returns 503 (VOICE_LIVEKIT_UNCONFIGURED) until LIVEKIT_*
// is set in workspaces-api/.env. The dev override (VITE_LIVEKIT_URL +
// VITE_LIVEKIT_DEV_TOKEN) + the 404 fallback below remain for local work before
// creds are wired.

import { withAuth } from '@/shared/api/auth-headers'

const API_BASE = import.meta.env.VITE_API_BASE_URL || ''

export interface RoomJoinGrant {
  /** LiveKit AccessToken JWT. */
  token: string
  /** SFU ws(s):// URL. */
  url: string
  /** The participant identity encoded into the token. */
  identity?: string
  /** The LiveKit room name (channel_media.livekit_room_name). */
  roomName?: string
}

export class RoomTokenError extends Error {}

/**
 * Resolve a LiveKit join grant for a media-enabled channel.
 *
 * Order:
 *   1. Dev override — VITE_LIVEKIT_URL + VITE_LIVEKIT_DEV_TOKEN (local only).
 *   2. The planned backend endpoint POST /v1/voice/rooms/:channelId/join.
 */
export async function fetchRoomToken(channelId: string, agentId?: string): Promise<RoomJoinGrant> {
  const devUrl = import.meta.env.VITE_LIVEKIT_URL as string | undefined
  const devToken = import.meta.env.VITE_LIVEKIT_DEV_TOKEN as string | undefined
  if (devUrl && devToken) {
    return { token: devToken, url: devUrl, roomName: channelId, identity: 'dev-self' }
  }

  const res = await fetch(`${API_BASE}/v1/voice/rooms/${encodeURIComponent(channelId)}/join`, {
    method: 'POST',
    headers: withAuth({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(agentId ? { agentId } : {}),
  })

  if (res.status === 404) {
    throw new RoomTokenError(
      'Voice room join endpoint is not available yet (POST /v1/voice/rooms/:id/join). ' +
        'Set VITE_LIVEKIT_URL + VITE_LIVEKIT_DEV_TOKEN for local testing until the backend ships it.',
    )
  }
  if (!res.ok) {
    throw new RoomTokenError(`Failed to join room (${res.status})`)
  }

  const body = await res.json().catch(() => null)
  const grant = (body?.data ?? body) as Partial<RoomJoinGrant> | null
  if (!grant?.token || !grant.url) {
    throw new RoomTokenError('Join response missing token/url')
  }
  return {
    token: grant.token,
    url: grant.url,
    identity: grant.identity,
    roomName: grant.roomName ?? channelId,
  }
}
