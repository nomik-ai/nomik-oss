// WS5 voice — in-call settings: a gear opens a popover organized like a real meeting app
// (Audio / Video sections, device pickers leading). Echo cancellation / noise suppression /
// auto-gain / voice isolation are MANDATORY and always on (not exposed — see voicePreferencesStore);
// the only choices are devices + background. Changes apply live and persist per-browser.

import { type ReactNode } from 'react'
import { Settings } from 'lucide-react'
import {
  Button,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  SimpleSelect,
  type SimpleSelectOption,
} from '@nomik/ui'
import { useMediaDevices } from '../hooks/useMediaDevices'
import { useVoicePrefsStore } from '../stores/voicePreferencesStore'
import { MicLevelMeter } from './MicLevelMeter'
import type { VoiceRoomState } from '../hooks/useVoiceRoom'

function toOptions(devices: MediaDeviceInfo[], fallback: string): SimpleSelectOption[] {
  return devices.map((d, i) => ({ value: d.deviceId, label: d.label || `${fallback} ${i + 1}` }))
}

/** A label stacked above its control — reads better than a cramped two-column row for
 *  long device names in a narrow popover. */
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label className="text-xs font-medium text-muted-foreground">{label}</Label>
      {children}
    </div>
  )
}

function SectionLabel({ children }: { children: ReactNode }) {
  return <p className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">{children}</p>
}

export function VoiceSettings({ room }: { room: VoiceRoomState }) {
  const { mics, cameras, speakers, supportsSpeakerSelect } = useMediaDevices()
  const { micId, cameraId, speakerId, backgroundBlur } = useVoicePrefsStore()

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="icon" aria-label="Audio and video settings">
          <Settings />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-[28rem] w-80 space-y-4 overflow-y-auto">
        {/* ── Audio ── */}
        <div className="space-y-3">
          <SectionLabel>Audio</SectionLabel>
          <Field label="Microphone">
            <SimpleSelect
              aria-label="Microphone"
              value={micId}
              options={toOptions(mics, 'Microphone')}
              onValueChange={(v) => void room.switchDevice('mic', v)}
              placeholder="Default microphone"
            />
            <div className="mt-1.5">
              <MicLevelMeter track={room.localAudioTrack} />
            </div>
            <p className="mt-1 text-label-xs text-muted-foreground">Echo &amp; noise cancellation are always on.</p>
          </Field>
          {supportsSpeakerSelect && (
            <Field label="Speaker">
              <SimpleSelect
                aria-label="Speaker"
                value={speakerId}
                options={toOptions(speakers, 'Speaker')}
                onValueChange={(v) => void room.switchDevice('speaker', v)}
                placeholder="Default speaker"
              />
            </Field>
          )}
        </div>

        <Separator />

        {/* ── Video ── */}
        <div className="space-y-3">
          <SectionLabel>Video</SectionLabel>
          <Field label="Camera">
            <SimpleSelect
              aria-label="Camera"
              value={cameraId}
              options={toOptions(cameras, 'Camera')}
              onValueChange={(v) => void room.switchDevice('camera', v)}
              placeholder="Default camera"
            />
          </Field>
          {cameras.length > 0 && (
            <Field label="Background">
              <SimpleSelect
                aria-label="Background"
                value={backgroundBlur ? 'blur' : 'none'}
                options={[
                  { value: 'none', label: 'None' },
                  { value: 'blur', label: 'Blur (uses your device)' },
                ]}
                onValueChange={(v) => void room.setBackgroundBlur(v === 'blur')}
              />
            </Field>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
