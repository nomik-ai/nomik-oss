import { useMemo } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@nomik/ui'
import { getRegisteredBindings } from '@/shared/hooks/useGlobalKeymap'
import { comboParts } from '@/shared/lib/keyboardGlyphs'

interface ShortcutsOverlayProps {
  open: boolean
  onClose: () => void
}

export function ShortcutsOverlay({ open, onClose }: ShortcutsOverlayProps) {
  // Snapshot when the overlay opens. Bindings registered after this won't show
  // until next open — fine, the registered set is stable per session in practice.
  const bindings = useMemo(() => (open ? getRegisteredBindings() : []), [open])
  const grouped = useMemo(() => {
    const out: Record<string, typeof bindings> = {}
    for (const b of bindings) {
      const key = b.scope === 'global' ? 'Global' : b.scope.charAt(0).toUpperCase() + b.scope.slice(1)
      ;(out[key] ??= []).push(b)
    }
    return out
  }, [bindings])

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          {bindings.length === 0 ? (
            <p className="text-sm text-muted-foreground">No shortcuts registered.</p>
          ) : Object.entries(grouped).map(([heading, group]) => (
            <section key={heading}>
              <h3 className="text-label-xs uppercase tracking-wide text-muted-foreground mb-1.5">{heading}</h3>
              <ul className="space-y-1">
                {group.map((b) => (
                  <li key={`${b.scope}:${b.combo}:${b.label}`} className="flex items-center justify-between text-sm">
                    <span>{b.label}</span>
                    <span className="flex gap-1">
                      {comboParts(b.combo).map((p, i) => (
                        <kbd key={i} className="text-label-xs border border-border rounded px-1.5 py-0.5 bg-fill-1">{p}</kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
