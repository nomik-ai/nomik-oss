import { useEffect, useRef } from 'react'

type KeyCombo = string
type KeyScope = 'global' | 'thread'

interface KeyBinding {
  readonly combo: KeyCombo
  readonly scope: KeyScope
  readonly handler: (e: KeyboardEvent) => void
  readonly label: string
  readonly preventDefault?: boolean
}

const bindings = new Set<KeyBinding>()
let listenerAttached = false

export function matchesCombo(combo: KeyCombo, e: KeyboardEvent): boolean {
  const parts = combo.toLowerCase().split('+').map((p) => p.trim())
  const key = parts[parts.length - 1]
  const needMod = parts.includes('mod')
  const needShift = parts.includes('shift')
  const needAlt = parts.includes('alt')

  const hasMod = e.metaKey || e.ctrlKey
  if (needMod !== hasMod) return false
  if (needShift !== e.shiftKey) return false
  if (needAlt !== e.altKey) return false
  return e.key.toLowerCase() === key
}

export function shouldSkipForFocus(e: KeyboardEvent): boolean {
  const target = e.target as HTMLElement | null
  if (!target) return false
  const editable = target.isContentEditable
  const isInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
  if (!editable && !isInput) return false
  if (e.metaKey || e.ctrlKey) return false
  if (e.key === 'Escape') return false
  return true
}

function handleKeydown(e: KeyboardEvent): void {
  if (shouldSkipForFocus(e)) return
  for (const b of bindings) {
    if (matchesCombo(b.combo, e)) {
      if (b.preventDefault !== false) e.preventDefault()
      b.handler(e)
      return
    }
  }
}

function ensureListener(): void {
  if (listenerAttached) return
  listenerAttached = true
  window.addEventListener('keydown', handleKeydown)
}

interface UseGlobalKeymapOpts {
  combo: KeyCombo
  handler: (e: KeyboardEvent) => void
  label: string
  scope?: KeyScope
  enabled?: boolean
  preventDefault?: boolean
}

export function useGlobalKeymap(opts: UseGlobalKeymapOpts): void {
  const handlerRef = useRef(opts.handler)
  useEffect(() => { handlerRef.current = opts.handler })

  const { combo, label, scope, enabled, preventDefault } = opts
  useEffect(() => {
    if (enabled === false) return
    const binding: KeyBinding = {
      combo,
      scope: scope ?? 'global',
      handler: (e) => handlerRef.current(e),
      label,
      preventDefault,
    }
    ensureListener()
    bindings.add(binding)
    return () => { bindings.delete(binding) }
  }, [combo, scope, label, enabled, preventDefault])
}

export interface RegisteredBinding {
  readonly combo: KeyCombo
  readonly scope: KeyScope
  readonly label: string
}

export function getRegisteredBindings(): RegisteredBinding[] {
  return Array.from(bindings, (b) => ({ combo: b.combo, scope: b.scope, label: b.label }))
}
