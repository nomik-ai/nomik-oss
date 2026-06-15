import { useState } from 'react'
import { useGlobalKeymap } from '@/shared/hooks/useGlobalKeymap'

export function useCommandPalette() {
  const [open, setOpen] = useState(false)
  useGlobalKeymap({
    combo: 'mod+k',
    label: 'Open command palette',
    handler: () => setOpen((o) => !o),
  })
  return { open, setOpen }
}
