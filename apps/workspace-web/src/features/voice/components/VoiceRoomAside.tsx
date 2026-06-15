// WS5 voice — the room as an ASIDE panel inside the chat (WS5-VOICE-CHANNEL-MEDIA §6).
//
// A voice/video room is a real channel: the transcript is the normal chat (ChannelView)
// and this is the live media module beside it — sidebar + transcript stay, you never
// leave the chat env. Rendered by AgentMessagingLayout when the chat route carries
// ?media=voice|video. Reuses the existing useVoiceRoom + VideoTile + RoomControls; the
// only difference from the retired full-page VoiceRoomPage is the shell (an aside column,
// not a WorkspaceShell page).

import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { ConnectionState } from 'livekit-client'
import { Video, X } from 'lucide-react'
import { Button, EmptyState, Spinner, cn } from '@nomik/ui'
import { useVoiceRoom } from '../hooks/useVoiceRoom'
import { VideoTile } from './VideoTile'
import { RoomControls } from './RoomControls'
import { VoiceSettings } from './VoiceSettings'

export function VoiceRoomAside({
  wsId,
  channelId,
  agentId,
  mode,
  labelOf,
}: {
  wsId: string
  channelId: string
  agentId?: string
  mode: 'voice' | 'video'
  labelOf: (id: string) => string
}) {
  const navigate = useNavigate()
  // mode gates the camera: 'voice' → mic only (camera off), 'video' → mic + camera.
  const room = useVoiceRoom(channelId, agentId, mode)

  // A dispatched agent joins LiveKit with an opaque identity ("agent-<jobId>") and no name,
  // so the raw tile would read "agent-AJ_…". The room's responding agent is `agentId`
  // (D-VOICE-34, one agent per room), so resolve any agent participant to its roster name.
  // Humans carry their display name on the LiveKit participant (RoomController sets it), so
  // prefer that, then fall back to the roster label.
  const remoteLabel = (identity: string, name?: string): string =>
    identity.startsWith('agent-') ? (agentId ? labelOf(agentId) : 'Agent') : name || labelOf(identity)
  const connect = room.connect
  const connected =
    room.connection === ConnectionState.Connected || room.connection === ConnectionState.Reconnecting

  // Opening the aside IS the join intent (the operator already clicked Voice/Video in the
  // channel header) — connect on mount, no second click. We DEFER the connect to a macrotask
  // and cancel it in cleanup: React StrictMode (dev) runs effects setup→cleanup→setup, so a
  // direct connect() would fire TWO /join requests → two dispatched agents. Deferral makes the
  // first pass's connect get cancelled before it runs, so connect() fires exactly once per real
  // mount (and never at all on a real unmount). connect() is also itself idempotent and does not
  // auto-retry after a failure (the manual Retry below covers that), so this can never loop.
  useEffect(() => {
    let cancelled = false
    const t = setTimeout(() => { if (!cancelled) void connect() }, 0)
    return () => { cancelled = true; clearTimeout(t) }
  }, [connect])

  // Close = leave the room but STAY in the channel (drop ?media → the aside unmounts,
  // the transcript remains). Never navigates away from the chat env.
  const close = () => {
    void room.disconnect()
    navigate(`/workspaces/${wsId}/c/${channelId}`)
  }

  return (
    <aside className="flex w-[440px] shrink-0 flex-col min-h-0 border-l border-border-highlight-soft bg-sidebar/40">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border-highlight-soft px-4">
        <Video size={16} className="text-primary" />
        <span className="text-sm font-medium">{mode === 'video' ? 'Video' : 'Voice'} room</span>
        <div className="flex-1" />
        <Button variant="ghost" size="icon" onClick={close} aria-label="Leave room">
          <X size={16} />
        </Button>
      </div>

      <div className="relative flex-1 overflow-y-auto p-3">
        {room.error ? (
          // Auto-join failed (mic permission, LiveKit down, …) — the only state that needs
          // a manual action. Everything else auto-connects, so no "Join" click on the happy path.
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={Video}
              title={`Couldn't join the ${mode} room`}
              description={room.error}
              action={
                <Button onClick={() => void connect()} variant="default">
                  Retry
                </Button>
              }
            />
          </div>
        ) : !connected ? (
          <div className="flex h-full items-center justify-center">
            <Spinner size="lg" label="Joining…" />
          </div>
        ) : null}

        {connected && (
          <>
            {room.remotes.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                Waiting for others to join…
              </div>
            ) : (
              <div className={cn('grid gap-2', room.remotes.length === 1 ? 'grid-cols-1' : 'grid-cols-2')}>
                {room.remotes.map((r) => (
                  <VideoTile key={r.identity} videoTrack={r.videoTrack} audioTrack={r.audioTrack} label={remoteLabel(r.identity, r.name)} />
                ))}
              </div>
            )}
            {/* Self-view only when our camera is on — in a voice call there's no point
                showing a "Camera off" box of yourself. */}
            {room.localVideoTrack && (
              <div className="pointer-events-none absolute bottom-3 right-3 w-32">
                <VideoTile videoTrack={room.localVideoTrack} label="You" mirror muted />
              </div>
            )}
          </>
        )}
      </div>

      {connected && (
        <div className="flex shrink-0 items-center justify-center gap-2 border-t border-border p-3">
          <RoomControls
            micEnabled={room.micEnabled}
            cameraEnabled={room.cameraEnabled}
            onToggleMic={() => void room.toggleMic()}
            onToggleCamera={() => void room.toggleCamera()}
            onLeave={close}
          />
          <VoiceSettings room={room} />
        </div>
      )}
    </aside>
  )
}
