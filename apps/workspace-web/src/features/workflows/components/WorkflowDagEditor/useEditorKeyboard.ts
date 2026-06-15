// Keyboard shortcuts for the DAG editor. Bound at window-level so the
// canvas doesn't need focus to handle them, but we IGNORE events whose
// target is a form field (inputs/textareas/contenteditable + CodeMirror)
// so typing in the right-side config panel doesn't trigger save/delete.

import { useEffect } from 'react'

export interface EditorKeyboardHandlers {
  onUndo?: () => void
  onRedo?: () => void
  onSave?: () => void
  onDelete?: () => void
  onEscape?: () => void
  onSelectAll?: () => void
  /** When canvas is focused and the user presses Up/Down — navigate
   *  selection through the step list. */
  onSelectPrev?: () => void
  onSelectNext?: () => void
  /** Master enable flag — false stops listening (used when editor is in a
   *  read-only mode or unmounted via lazy load). */
  enabled?: boolean
}

const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

function isFormTarget(target: EventTarget | null): boolean {
  if (!target) return false
  const el = target as HTMLElement
  if (FORM_TAGS.has(el.tagName)) return true
  if (el.isContentEditable) return true
  // CodeMirror's editable surface is a div with role="textbox" + cm-content.
  if (el.closest('.cm-content')) return true
  if (el.closest('[role="textbox"]')) return true
  return false
}

export function useEditorKeyboard(handlers: EditorKeyboardHandlers): void {
  useEffect(() => {
    if (handlers.enabled === false) return
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const key = e.key

      // Cmd+S — save (always, even when typing — that's the universal expectation)
      if (mod && key.toLowerCase() === 's') {
        e.preventDefault()
        handlers.onSave?.()
        return
      }

      // Cmd+Z / Cmd+Shift+Z — undo / redo (skip when typing)
      if (mod && key.toLowerCase() === 'z') {
        if (isFormTarget(e.target)) return
        e.preventDefault()
        if (e.shiftKey) handlers.onRedo?.()
        else handlers.onUndo?.()
        return
      }
      // Cmd+Y — alternate redo (Windows convention)
      if (mod && key.toLowerCase() === 'y') {
        if (isFormTarget(e.target)) return
        e.preventDefault()
        handlers.onRedo?.()
        return
      }

      // Cmd+A — select all (canvas only)
      if (mod && key.toLowerCase() === 'a') {
        if (isFormTarget(e.target)) return
        e.preventDefault()
        handlers.onSelectAll?.()
        return
      }

      // Delete / Backspace — remove selected step
      if (key === 'Delete' || key === 'Backspace') {
        if (isFormTarget(e.target)) return
        e.preventDefault()
        handlers.onDelete?.()
        return
      }

      // Escape — deselect
      if (key === 'Escape') {
        if (isFormTarget(e.target)) {
          // Let inputs handle their own escape (close menus, blur, etc.)
          return
        }
        e.preventDefault()
        handlers.onEscape?.()
        return
      }

      // Arrow keys — navigate step selection (canvas only)
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        if (isFormTarget(e.target)) return
        e.preventDefault()
        if (key === 'ArrowUp') handlers.onSelectPrev?.()
        else handlers.onSelectNext?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handlers])
}
