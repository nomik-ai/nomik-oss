// WS5 voice — per-browser media preferences (device choices + background blur).
//
// Device IDs are browser/OS-specific and NOT portable across machines, so these live in
// localStorage (never a backend prefs store). Audio-quality processing (echo cancellation,
// noise suppression, auto-gain, voice isolation) is MANDATORY and always on — it's not a
// user preference: turning it off causes echo loops / poor transcription, so it isn't exposed.

import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'

export interface VoicePreferences {
  /** Selected input/output device ids (undefined = browser default). */
  micId?: string
  cameraId?: string
  speakerId?: string
  /** Client-side MediaPipe background blur on the camera (opt-in — it's per-frame ML). */
  backgroundBlur: boolean
  setDevice: (kind: 'mic' | 'camera' | 'speaker', deviceId: string) => void
  setBackgroundBlur: (on: boolean) => void
}

export const useVoicePrefsStore = create<VoicePreferences>()(
  persist(
    (set) => ({
      backgroundBlur: false,
      setDevice: (kind, deviceId) =>
        set(kind === 'mic' ? { micId: deviceId } : kind === 'camera' ? { cameraId: deviceId } : { speakerId: deviceId }),
      setBackgroundBlur: (on) => set({ backgroundBlur: on }),
    }),
    {
      name: 'nomik.voice-prefs',
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ micId: s.micId, cameraId: s.cameraId, speakerId: s.speakerId, backgroundBlur: s.backgroundBlur }),
    },
  ),
)

/** Mic capture constraints: the chosen device + the MANDATORY, always-on quality processing.
 *  voiceIsolation is experimental/browser-dependent and harmlessly ignored where unsupported. */
export function audioCaptureFromPrefs(p: VoicePreferences) {
  return {
    ...(p.micId ? { deviceId: p.micId } : {}),
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    voiceIsolation: true,
  }
}
