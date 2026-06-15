// WS5 voice — a live mic input meter for the settings panel ("is it hearing me?").
// Uses livekit-client's createAudioAnalyser on the local mic track; cloneTrack:true so it
// monitors raw input even while the mic is muted (so you can test a device without unmuting).

import { useEffect, useRef, useState } from 'react'
import { createAudioAnalyser, type LocalAudioTrack } from 'livekit-client'

export function MicLevelMeter({ track }: { track?: LocalAudioTrack }) {
  const [level, setLevel] = useState(0)
  const rafRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    if (!track) {
      setLevel(0)
      return
    }
    let stopped = false
    let cleanup: (() => Promise<void>) | undefined
    try {
      const { calculateVolume, cleanup: dispose } = createAudioAnalyser(track, { cloneTrack: true })
      cleanup = dispose
      const tick = () => {
        if (stopped) return
        setLevel(Math.min(1, calculateVolume()))
        rafRef.current = requestAnimationFrame(tick)
      }
      tick()
    } catch {
      setLevel(0)
    }
    return () => {
      stopped = true
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      void cleanup?.()
    }
  }, [track])

  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" role="meter" aria-label="Microphone input level" aria-valuenow={Math.round(level * 100)} aria-valuemin={0} aria-valuemax={100}>
      <div
        className="h-full rounded-full bg-primary transition-[width] duration-75 ease-out"
        style={{ width: `${Math.round(level * 100)}%` }}
      />
    </div>
  )
}
