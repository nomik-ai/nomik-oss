// WS5 voice — enumerate the browser's mic / camera / speaker devices for the settings
// panel, and keep the list live (re-enumerate when a headset is plugged/unplugged).
//
// Labels are only populated once media permission is granted — which it is in-call (the
// room already captured the mic), so this is always called from the connected panel.

import { useCallback, useEffect, useState } from 'react'
import { supportsAudioOutputSelection } from 'livekit-client'

export interface MediaDeviceLists {
  mics: MediaDeviceInfo[]
  cameras: MediaDeviceInfo[]
  speakers: MediaDeviceInfo[]
  /** Speaker (audiooutput) selection isn't supported on every browser (e.g. Firefox). */
  supportsSpeakerSelect: boolean
  refresh: () => void
}

export function useMediaDevices(): MediaDeviceLists {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])

  const refresh = useCallback(() => {
    if (!navigator.mediaDevices?.enumerateDevices) return
    navigator.mediaDevices
      .enumerateDevices()
      .then((d) => setDevices(d.filter((x) => x.deviceId))) // drop placeholder entries with no id
      .catch(() => setDevices([]))
  }, [])

  useEffect(() => {
    refresh()
    const md = navigator.mediaDevices
    if (!md?.addEventListener) return
    md.addEventListener('devicechange', refresh)
    return () => md.removeEventListener('devicechange', refresh)
  }, [refresh])

  return {
    mics: devices.filter((d) => d.kind === 'audioinput'),
    cameras: devices.filter((d) => d.kind === 'videoinput'),
    speakers: devices.filter((d) => d.kind === 'audiooutput'),
    supportsSpeakerSelect: supportsAudioOutputSelection(),
    refresh,
  }
}
