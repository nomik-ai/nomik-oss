import * as React from "react"
import Cropper, { type Area } from "react-easy-crop"
import { Button } from "../components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog"
import { Label } from "../components/ui/label"
import { Slider } from "../components/ui/slider"

/**
 * AvatarUploader — pattern primitive for photo upload + circular crop.
 *
 * The accountant-shaped flow:
 *   1. parent renders <AvatarUploader open={...} ... />
 *   2. user picks a file via the hidden <input> (parent triggers it)
 *   3. dialog opens with react-easy-crop on the file's object URL
 *   4. user drags + zooms to a circular crop
 *   5. user clicks Save → component canvas-extracts the cropped square,
 *      re-encodes as WebP (browser-supported), calls `onSave(blob)`
 *   6. parent uploads the blob via its own API client (we're presentational)
 *
 * Why a Blob, not a File: a re-encoded crop is no longer the original file;
 * naming it would be a lie. Consumers wrap it in FormData with a filename
 * of their choosing.
 *
 * SOTA notes: react-easy-crop is the canonical 2020+ lib for this shape,
 * used by Linear / Notion / Vercel. The wheel-zoom + pinch-zoom + drag is
 * exactly what users expect; rolling our own UX is the premature-DIY trap.
 */
export interface AvatarUploaderProps {
  /** Controlled dialog state. */
  open: boolean
  /** Called when the dialog is closed via X / overlay / Cancel. */
  onClose: () => void
  /** The image file the user picked (any size, any format the browser can
   *  decode — JPEG/PNG/WebP/HEIC*). The parent owns the file picker because
   *  hidden inputs are easier when the trigger isn't inside the dialog. */
  file: File | null
  /** Called with the cropped + re-encoded WebP blob (256×256 by default). */
  onSave: (blob: Blob) => Promise<void> | void
  /** Output square edge in pixels. Default 256 matches accounts-api server-
   *  side resize, so the server's downstream resize is a no-op when the
   *  client crop is already perfect. */
  outputSize?: number
  /** Saving state for the button label + disable. Parents typically wire
   *  this to their mutation's isPending so the button shows progress. */
  saving?: boolean
}

// Promise-based wrapper around `new Image()` + `URL.createObjectURL` so the
// crop math runs against decoded pixel dimensions, not whatever the file
// claims. Object URL is revoked on completion (success or failure).
async function loadImage(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file)
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error("image-decode-failed"))
      img.src = url
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}

// Extract the cropped square as a Blob. Canvas2D is fine for 256×256 — no
// need for OffscreenCanvas / Web Workers at this size. Re-encodes to WebP
// because every modern browser supports it and the wire payload is ~3×
// smaller than PNG at visually-indistinguishable quality.
async function cropToBlob(
  file: File,
  area: Area,
  size: number,
): Promise<Blob> {
  const img = await loadImage(file)
  const canvas = document.createElement("canvas")
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("canvas-2d-unavailable")
  ctx.drawImage(img, area.x, area.y, area.width, area.height, 0, 0, size, size)
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("canvas-toblob-null"))),
      "image/webp",
      0.9,
    )
  })
}

export function AvatarUploader({
  open,
  onClose,
  file,
  onSave,
  outputSize = 256,
  saving = false,
}: AvatarUploaderProps): React.ReactElement {
  // Object URL for the picker — created lazily off the file, revoked when
  // the file changes or the component unmounts. Cropper consumes this as
  // its `image` source.
  const [imageSrc, setImageSrc] = React.useState<string | null>(null)
  const [crop, setCrop] = React.useState({ x: 0, y: 0 })
  const [zoom, setZoom] = React.useState(1)
  const [croppedArea, setCroppedArea] = React.useState<Area | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!file) {
      setImageSrc(null)
      return
    }
    const url = URL.createObjectURL(file)
    setImageSrc(url)
    setCrop({ x: 0, y: 0 })
    setZoom(1)
    setCroppedArea(null)
    setError(null)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const onCropComplete = React.useCallback((_cropped: Area, pixels: Area) => {
    setCroppedArea(pixels)
  }, [])

  const handleSave = async (): Promise<void> => {
    if (!file || !croppedArea) return
    try {
      const blob = await cropToBlob(file, croppedArea, outputSize)
      await onSave(blob)
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "crop-failed"
      setError(msg)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Crop your photo</DialogTitle>
          <DialogDescription>
            Drag to reposition. Use the slider or scroll to zoom.
          </DialogDescription>
        </DialogHeader>

        <div className="relative h-72 w-full overflow-hidden rounded-md bg-muted">
          {imageSrc && (
            <Cropper
              image={imageSrc}
              crop={crop}
              zoom={zoom}
              aspect={1}
              cropShape="round"
              showGrid={false}
              onCropChange={setCrop}
              onZoomChange={setZoom}
              onCropComplete={onCropComplete}
            />
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="avatar-zoom">Zoom</Label>
          <Slider
            id="avatar-zoom"
            value={[zoom]}
            min={1}
            max={3}
            step={0.01}
            onValueChange={(v) => setZoom(v[0] ?? 1)}
          />
        </div>

        {error && (
          <p className="text-destructive text-sm" role="alert">
            Could not crop the image: {error}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={!croppedArea || saving}>
            {saving ? "Saving…" : "Save photo"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
