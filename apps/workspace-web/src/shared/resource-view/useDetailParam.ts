// resource-view kit — URL-addressable open state for a detail panel, generalizing the records browser's
// `?r=<id>` / `?rv=full`. The open item + its fullscreen flag live in the query string, so a peek is
// shareable, the browser Back button closes it, and a reload re-opens it. A feature wires onOpen→open(id),
// the panel's onClose→close(), and the expand control→toggleFullscreen().
import { useCallback } from 'react'
import { useSearchParams } from 'react-router'

export interface DetailParam {
  openId: string | null
  fullscreen: boolean
  open: (id: string) => void
  close: () => void
  toggleFullscreen: () => void
}

/** @param idParam query key for the open item id (default 'item'). @param viewParam key for the view mode
 *  (default 'view'; value 'full' = fullscreen). Distinct keys per surface let two panels coexist on a page. */
export function useDetailParam(idParam = 'item', viewParam = 'view'): DetailParam {
  const [params, setParams] = useSearchParams()
  const openId = params.get(idParam)
  const fullscreen = params.get(viewParam) === 'full'

  const open = useCallback((id: string) => {
    // Switching from one peek to another shouldn't stack history (the peek is non-modal — clicking row B
    // while A is open just swaps it); only the FIRST open pushes an entry, so Back closes the peek instead
    // of walking back through every row you previewed. A no-op re-open of the same id changes nothing.
    if (params.get(idParam) === id && !params.has(viewParam)) return // already showing this peek
    const wasOpen = params.has(idParam)
    setParams((prev: URLSearchParams) => {
      const next = new URLSearchParams(prev)
      next.set(idParam, id)
      next.delete(viewParam) // a fresh open starts as a side peek
      return next
    }, { replace: wasOpen })
  }, [params, idParam, viewParam, setParams])

  const close = useCallback(() => {
    setParams((prev: URLSearchParams) => {
      const next = new URLSearchParams(prev)
      next.delete(idParam)
      next.delete(viewParam)
      return next
    }, { replace: true })
  }, [idParam, viewParam, setParams])

  const toggleFullscreen = useCallback(() => {
    setParams((prev: URLSearchParams) => {
      const next = new URLSearchParams(prev)
      if (next.get(viewParam) === 'full') next.delete(viewParam)
      else next.set(viewParam, 'full')
      return next
    }, { replace: true })
  }, [viewParam, setParams])

  return { openId, fullscreen, open, close, toggleFullscreen }
}
