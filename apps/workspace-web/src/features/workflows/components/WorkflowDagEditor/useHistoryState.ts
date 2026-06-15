// Generic undo/redo state hook. Wraps a single value (typically a big
// state object) with past/present/future arrays so any mutation can be
// rolled back / re-applied with Cmd+Z / Cmd+Shift+Z.
//
// Why custom and not Zustand's middleware: we already use useState
// elsewhere in this app; introducing Zustand just for one slice would be
// inconsistency tax. The hook is ~40 lines.
//
// History is capped at HISTORY_LIMIT entries — past beyond that drops off
// (you can still rewind to the last HISTORY_LIMIT mutations, not the
// beginning of time). Prevents memory blow-up on long sessions.

import { useCallback, useReducer } from 'react'

const HISTORY_LIMIT = 100

interface HistoryState<T> {
  past: T[]
  present: T
  future: T[]
}

type HistoryAction<T> =
  | { type: 'set'; next: T }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset'; next: T }

function reducer<T>(state: HistoryState<T>, action: HistoryAction<T>): HistoryState<T> {
  switch (action.type) {
    case 'set': {
      if (Object.is(action.next, state.present)) return state
      const past = [...state.past, state.present]
      if (past.length > HISTORY_LIMIT) past.shift()
      return { past, present: action.next, future: [] }
    }
    case 'undo': {
      if (state.past.length === 0) return state
      const previous = state.past[state.past.length - 1]
      const past = state.past.slice(0, -1)
      return { past, present: previous, future: [state.present, ...state.future] }
    }
    case 'redo': {
      if (state.future.length === 0) return state
      const next = state.future[0]
      const future = state.future.slice(1)
      return { past: [...state.past, state.present], present: next, future }
    }
    case 'reset':
      return { past: [], present: action.next, future: [] }
  }
}

export interface UseHistoryStateApi<T> {
  state: T
  set: (next: T | ((prev: T) => T)) => void
  undo: () => void
  redo: () => void
  reset: (next: T) => void
  canUndo: boolean
  canRedo: boolean
}

export function useHistoryState<T>(initial: T): UseHistoryStateApi<T> {
  const [history, dispatch] = useReducer(reducer<T>, { past: [], present: initial, future: [] })

  const set = useCallback((next: T | ((prev: T) => T)) => {
    dispatch({
      type: 'set',
      next: typeof next === 'function'
        ? (next as (prev: T) => T)(history.present)
        : next,
    })
  }, [history.present])

  const undo = useCallback(() => dispatch({ type: 'undo' }), [])
  const redo = useCallback(() => dispatch({ type: 'redo' }), [])
  const reset = useCallback((next: T) => dispatch({ type: 'reset', next }), [])

  return {
    state: history.present,
    set,
    undo,
    redo,
    reset,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
  }
}
