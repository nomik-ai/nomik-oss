// WS5 voice — workspace-web LiveKit room hook.
//
// Wraps `livekit-client`'s `Room` in React state: connect, publish mic (+ camera in video
// mode), expose remote tracks + a local self-view, mute/cam toggles, and live device
// selection (mic/camera/speaker) + audio-processing toggles. The component layer (VideoTile)
// attaches tracks to <video>/<audio> elements via track.attach(el).
//
// Real livekit-client API used (verified against livekit-client@2.19.0 .d.ts):
//   const room = new Room({ audioCaptureDefaults, videoCaptureDefaults, audioOutput })
//   room.localParticipant.setMicrophoneEnabled(bool) / .setCameraEnabled(bool)
//   room.switchActiveDevice(kind, deviceId)            (live device change)
//   localAudioTrack.restartTrack(audioCaptureOptions)  (live noise-suppression etc.)
//   room.on(RoomEvent.{TrackSubscribed,LocalTrackPublished,Disconnected,...}, …)

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ConnectionState,
  type LocalAudioTrack,
  type LocalTrackPublication,
  type LocalVideoTrack,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  Room,
  RoomEvent,
  Track,
} from 'livekit-client'
import { fetchRoomToken } from '../api/voiceRoomApi'
import { useVoicePrefsStore, audioCaptureFromPrefs } from '../stores/voicePreferencesStore'

export interface RemoteVideoEntry {
  /** participant identity (stable key). */
  identity: string
  name?: string
  /** the subscribed camera video track, if any. */
  videoTrack?: RemoteTrack
  /** the subscribed microphone audio track, if any. */
  audioTrack?: RemoteTrack
}

export type DeviceKind = 'mic' | 'camera' | 'speaker'

export interface VoiceRoomState {
  connection: ConnectionState
  error?: string
  /** local camera track (self-view), undefined until camera is on. */
  localVideoTrack?: Track
  /** local mic track — drives the settings level meter. */
  localAudioTrack?: LocalAudioTrack
  micEnabled: boolean
  cameraEnabled: boolean
  /** remote participants keyed by identity. */
  remotes: RemoteVideoEntry[]
  connect: () => Promise<void>
  disconnect: () => Promise<void>
  toggleMic: () => Promise<void>
  toggleCamera: () => Promise<void>
  /** Live device switch; also persisted to prefs so the NEXT join reuses it. */
  switchDevice: (kind: DeviceKind, deviceId: string) => Promise<void>
  /** Toggle client-side MediaPipe background blur on the camera (lazy-loaded). */
  setBackgroundBlur: (on: boolean) => Promise<void>
}

const DEVICE_KIND: Record<DeviceKind, MediaDeviceKind> = {
  mic: 'audioinput',
  camera: 'videoinput',
  speaker: 'audiooutput',
}

export function useVoiceRoom(
  channelId: string,
  agentId?: string,
  mode: 'voice' | 'video' = 'video',
): VoiceRoomState {
  const roomRef = useRef<Room | null>(null)
  // True only while WE tear the room down (leave button / unmount / a failed connect),
  // so the Disconnected handler can tell an intentional leave from an UNEXPECTED drop
  // (server teardown, network blip) and surface a Retry on the latter.
  const intentionalDisconnect = useRef(false)
  const [connection, setConnection] = useState<ConnectionState>(ConnectionState.Disconnected)
  const [error, setError] = useState<string | undefined>()
  const [micEnabled, setMicEnabled] = useState(false)
  const [cameraEnabled, setCameraEnabled] = useState(false)
  const [localVideoTrack, setLocalVideoTrack] = useState<Track | undefined>()
  const [localAudioTrack, setLocalAudioTrack] = useState<LocalAudioTrack | undefined>()
  const [remotes, setRemotes] = useState<RemoteVideoEntry[]>([])

  // Recompute the remotes list from the room's current participant set. Cheap
  // and idempotent — called on every track/participant event so the view always
  // mirrors the room.
  const syncRemotes = useCallback(() => {
    const room = roomRef.current
    if (!room) return
    const next: RemoteVideoEntry[] = []
    room.remoteParticipants.forEach((p: RemoteParticipant) => {
      const entry: RemoteVideoEntry = { identity: p.identity, name: p.name }
      p.trackPublications.forEach((pub: RemoteTrackPublication) => {
        if (!pub.track) return
        if (pub.kind === Track.Kind.Video) entry.videoTrack = pub.track
        if (pub.kind === Track.Kind.Audio) entry.audioTrack = pub.track
      })
      next.push(entry)
    })
    setRemotes(next)
  }, [])

  const micTrack = useCallback((): LocalAudioTrack | undefined => {
    return roomRef.current?.localParticipant.getTrackPublication(Track.Source.Microphone)?.audioTrack
  }, [])

  const cameraTrack = useCallback((): LocalVideoTrack | undefined => {
    return roomRef.current?.localParticipant.getTrackPublication(Track.Source.Camera)?.videoTrack
  }, [])

  // Background blur runs client-side (MediaPipe). Lazy-import the processor so its WASM/model
  // only loads when blur is actually turned on — keeps the bundle + idle cost lean.
  const applyBlur = useCallback(
    async (on: boolean) => {
      const track = cameraTrack()
      if (!track) return
      try {
        if (on) {
          const { BackgroundBlur, supportsBackgroundProcessors } = await import('@livekit/track-processors')
          if (!supportsBackgroundProcessors()) return
          await track.setProcessor(BackgroundBlur(10), true)
        } else {
          await track.stopProcessor()
        }
      } catch {
        /* model load failed / unsupported / no processor to stop — leave the raw track */
      }
    },
    [cameraTrack],
  )

  const connect = useCallback(async () => {
    if (roomRef.current) return
    setError(undefined)
    setConnection(ConnectionState.Connecting)
    // Apply persisted device + processing prefs at join (read once, non-reactively).
    const prefs = useVoicePrefsStore.getState()
    const room = new Room({
      adaptiveStream: true,
      dynacast: true,
      audioCaptureDefaults: audioCaptureFromPrefs(prefs),
      videoCaptureDefaults: prefs.cameraId ? { deviceId: prefs.cameraId } : {},
      audioOutput: prefs.speakerId ? { deviceId: prefs.speakerId } : {},
    })
    roomRef.current = room

    room
      .on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => setConnection(state))
      .on(RoomEvent.TrackSubscribed, () => syncRemotes())
      .on(RoomEvent.TrackUnsubscribed, () => syncRemotes())
      .on(RoomEvent.ParticipantConnected, () => syncRemotes())
      .on(RoomEvent.ParticipantDisconnected, () => syncRemotes())
      .on(RoomEvent.TrackMuted, () => syncRemotes())
      .on(RoomEvent.TrackUnmuted, () => syncRemotes())
      .on(RoomEvent.LocalTrackPublished, (pub: LocalTrackPublication) => {
        if (pub.kind === Track.Kind.Video) setLocalVideoTrack(pub.track ?? undefined)
        if (pub.kind === Track.Kind.Audio) setLocalAudioTrack(pub.audioTrack ?? undefined)
      })
      .on(RoomEvent.LocalTrackUnpublished, (pub: LocalTrackPublication) => {
        if (pub.kind === Track.Kind.Video) setLocalVideoTrack(undefined)
        if (pub.kind === Track.Kind.Audio) setLocalAudioTrack(undefined)
      })
      .on(RoomEvent.Disconnected, () => {
        setConnection(ConnectionState.Disconnected)
        setRemotes([])
        setLocalVideoTrack(undefined)
        setLocalAudioTrack(undefined)
        setMicEnabled(false)
        setCameraEnabled(false)
        // CRITICAL: release the room ref so connect() can re-establish. Without this an
        // UNEXPECTED drop (server teardown, network blip, far-region LiveKit) leaves
        // roomRef pointing at a dead Room, and connect()'s `if (roomRef.current) return`
        // guard makes every later join a silent no-op (panel re-opens, no /join request
        // ever fires). On an unintentional drop, surface a Retry; intentional leaves don't.
        roomRef.current = null
        if (!intentionalDisconnect.current) {
          setError('Lost connection to the room. Click Retry to rejoin.')
        }
        intentionalDisconnect.current = false
      })

    try {
      const grant = await fetchRoomToken(channelId, agentId)
      await room.connect(grant.url, grant.token)
      // Voice room → MIC ONLY (camera off; the toggle stays available to turn it on).
      // Video room → mic + camera. This is the only behavioral difference between the two.
      const wantCamera = mode === 'video'
      await room.localParticipant.setMicrophoneEnabled(true)
      if (wantCamera) await room.localParticipant.setCameraEnabled(true)
      setMicEnabled(true)
      setCameraEnabled(wantCamera)
      setLocalAudioTrack(micTrack())
      const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera)
      setLocalVideoTrack(wantCamera ? camPub?.track ?? undefined : undefined)
      if (wantCamera && prefs.backgroundBlur) await applyBlur(true)
      syncRemotes()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to join the room')
      setConnection(ConnectionState.Disconnected)
      // Our own teardown — don't let the Disconnected handler overwrite the real error.
      intentionalDisconnect.current = true
      try {
        await room.disconnect()
      } catch {
        /* never connected */
      }
      roomRef.current = null
    }
  }, [channelId, agentId, mode, syncRemotes, micTrack, applyBlur])

  const disconnect = useCallback(async () => {
    const room = roomRef.current
    if (!room) return
    intentionalDisconnect.current = true
    await room.disconnect()
    roomRef.current = null
  }, [])

  const toggleMic = useCallback(async () => {
    const room = roomRef.current
    if (!room) return
    const next = !micEnabled
    await room.localParticipant.setMicrophoneEnabled(next)
    setMicEnabled(next)
  }, [micEnabled])

  const toggleCamera = useCallback(async () => {
    const room = roomRef.current
    if (!room) return
    const next = !cameraEnabled
    await room.localParticipant.setCameraEnabled(next)
    setCameraEnabled(next)
    const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera)
    setLocalVideoTrack(next ? camPub?.track ?? undefined : undefined)
    // Re-apply blur when turning the camera back on (a fresh camera track has no processor).
    if (next && useVoicePrefsStore.getState().backgroundBlur) await applyBlur(true)
  }, [cameraEnabled, applyBlur])

  const switchDevice = useCallback(
    async (kind: DeviceKind, deviceId: string) => {
      // Persist first so the next join reuses it even if we're not currently connected.
      useVoicePrefsStore.getState().setDevice(kind, deviceId)
      const room = roomRef.current
      if (!room) return
      try {
        await room.switchActiveDevice(DEVICE_KIND[kind], deviceId)
      } catch {
        /* device may have been unplugged between enumerate and switch */
      }
      if (kind === 'camera') {
        const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera)
        setLocalVideoTrack(camPub?.track ?? undefined)
      }
      if (kind === 'mic') setLocalAudioTrack(micTrack())
    },
    [micTrack],
  )

  const setBackgroundBlur = useCallback(
    async (on: boolean) => {
      useVoicePrefsStore.getState().setBackgroundBlur(on)
      await applyBlur(on)
    },
    [applyBlur],
  )

  // Tear the room down on unmount so a navigation-away never leaks a live
  // connection / camera capture.
  useEffect(() => {
    return () => {
      const room = roomRef.current
      if (room) {
        intentionalDisconnect.current = true
        void room.disconnect()
        roomRef.current = null
      }
    }
  }, [])

  return {
    connection,
    error,
    localVideoTrack,
    localAudioTrack,
    micEnabled,
    cameraEnabled,
    remotes,
    connect,
    disconnect,
    toggleMic,
    toggleCamera,
    switchDevice,
    setBackgroundBlur,
  }
}
