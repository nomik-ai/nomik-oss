// WS5 voice PR2 — a single participant video tile.
//
// Attaches a livekit-client Track to a <video> element via track.attach(el) and
// detaches on cleanup — the real SDK API (RemoteVideoTrack/LocalVideoTrack both
// expose attach(HTMLMediaElement)/detach()). Audio tracks are attached to a
// hidden <audio> element so remote voices are audible.

import { useEffect, useRef } from 'react'
import type { Track } from 'livekit-client'
import { cn } from '@nomik/ui'

interface VideoTileProps {
  /** the camera track to render; absent → camera-off placeholder. */
  videoTrack?: Track
  /** the audio track to play (remote participants only; local is not played back). */
  audioTrack?: Track
  label: string
  /** mirror the local self-view (front camera convention). */
  mirror?: boolean
  /** muted self-view (never play local audio back). */
  muted?: boolean
}

export function VideoTile({ videoTrack, audioTrack, label, mirror = false, muted = false }: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)

  useEffect(() => {
    const el = videoRef.current
    if (!videoTrack || !el) return
    videoTrack.attach(el)
    return () => {
      videoTrack.detach(el)
    }
  }, [videoTrack])

  useEffect(() => {
    const el = audioRef.current
    if (!audioTrack || !el) return
    audioTrack.attach(el)
    return () => {
      audioTrack.detach(el)
    }
  }, [audioTrack])

  return (
    <div className="relative aspect-video overflow-hidden rounded-lg border border-border bg-muted/40">
      {videoTrack ? (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={muted}
          className={cn('h-full w-full object-cover', mirror && '-scale-x-100')}
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-sm text-muted-foreground">
          Camera off
        </div>
      )}
      {audioTrack && <audio ref={audioRef} autoPlay />}
      <span className="absolute bottom-1.5 left-1.5 rounded bg-background/70 px-1.5 py-0.5 text-xs font-medium text-foreground">
        {label}
      </span>
    </div>
  )
}
