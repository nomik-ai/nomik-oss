// WS5 voice PR2 — in-room control bar: mic toggle, camera toggle, leave.

import { Mic, MicOff, PhoneOff, Video, VideoOff } from 'lucide-react'
import { Button, Tooltip, TooltipContent, TooltipTrigger } from '@nomik/ui'

interface RoomControlsProps {
  micEnabled: boolean
  cameraEnabled: boolean
  onToggleMic: () => void
  onToggleCamera: () => void
  onLeave: () => void
}

export function RoomControls({
  micEnabled,
  cameraEnabled,
  onToggleMic,
  onToggleCamera,
  onLeave,
}: RoomControlsProps) {
  return (
    <div className="flex items-center justify-center gap-2 rounded-full border border-border bg-card px-3 py-2 shadow-sm">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant={micEnabled ? 'secondary' : 'outline'}
            size="icon"
            onClick={onToggleMic}
            aria-pressed={micEnabled}
            aria-label={micEnabled ? 'Mute microphone' : 'Unmute microphone'}
          >
            {micEnabled ? <Mic /> : <MicOff />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{micEnabled ? 'Mute' : 'Unmute'}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant={cameraEnabled ? 'secondary' : 'outline'}
            size="icon"
            onClick={onToggleCamera}
            aria-pressed={cameraEnabled}
            aria-label={cameraEnabled ? 'Turn camera off' : 'Turn camera on'}
          >
            {cameraEnabled ? <Video /> : <VideoOff />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{cameraEnabled ? 'Stop video' : 'Start video'}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="destructive" size="icon" onClick={onLeave} aria-label="Leave room">
            <PhoneOff />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Leave</TooltipContent>
      </Tooltip>
    </div>
  )
}
