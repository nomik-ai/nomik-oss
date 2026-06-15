// 🟦 PRESENTATION — Modal wrapper for the TriggersTab.
//
// Wraps the per-binding inbound-webhook control surface in the project's
// AlertDialog primitive (the only modal currently in @nomik/ui). Semantically
// a stretch — AlertDialog is meant for destructive confirmations — but it
// gives us focus trap + ESC + scroll lock + portal rendering for free, and
// adding a second Dialog primitive just for this surface is overengineering.
//
// Tier 3.3 — when a workspace has multiple active bindings of the same kind
// (two Slacks, two GitHubs from different orgs), the modal renders a
// SimpleSelect above the TriggersTab so the operator can switch which
// binding's triggers they're viewing without closing + reopening.

import { useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  SimpleSelect,
} from '@nomik/ui'
import type { ConnectorKind } from '../api/connectionsApi'
import { TriggersTab } from './TriggersTab'

export interface TriggersModalBinding {
  id: string
  /** Display label — typically a derived name (e.g. account email, org slug,
   *  or 'Binding 1 / Binding 2' fallback) so the operator can pick the right
   *  one. The catalog response doesn't have account-level metadata yet, so
   *  the IntegrationsIndex falls back to a short id suffix. */
  label: string
}

interface TriggersModalProps {
  workspaceId: string
  kind: ConnectorKind
  displayName: string
  /** Active bindings of `kind` in the workspace. The modal shows a picker
   *  when this has more than one entry; otherwise the picker is hidden and
   *  the single binding is selected by default. */
  bindings: TriggersModalBinding[]
  /** Pre-selected binding id. Falls back to bindings[0].id when omitted or
   *  when the id isn't in `bindings`. */
  initialBindingId?: string
  open: boolean
  onClose: () => void
}

export function TriggersModal({
  workspaceId,
  kind,
  displayName,
  bindings,
  initialBindingId,
  open,
  onClose,
}: TriggersModalProps) {
  const initial = bindings.find((b) => b.id === initialBindingId)?.id ?? bindings[0]?.id ?? ''
  const [selectedId, setSelectedId] = useState(initial)
  const activeBinding = bindings.find((b) => b.id === selectedId) ?? bindings[0]

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <AlertDialogContent className="max-w-2xl">
        <AlertDialogTitle className="sr-only">{displayName} triggers</AlertDialogTitle>
        <AlertDialogDescription className="sr-only">
          Manage automation triggers for {displayName}.
        </AlertDialogDescription>
        {bindings.length > 1 && (
          <div className="border-b border-border px-4 py-3">
            <label htmlFor="triggers-modal-binding-picker" className="block text-xs uppercase tracking-wider text-muted-foreground">
              Binding ({bindings.length} active)
            </label>
            <div className="mt-1 max-w-md">
              <SimpleSelect
                id="triggers-modal-binding-picker"
                value={selectedId}
                onValueChange={setSelectedId}
                options={bindings.map((b) => ({ value: b.id, label: b.label }))}
              />
            </div>
          </div>
        )}
        {activeBinding && (
          <TriggersTab
            workspaceId={workspaceId}
            kind={kind}
            bindingId={activeBinding.id}
            displayName={displayName}
          />
        )}
        <AlertDialogFooter>
          <AlertDialogAction onClick={onClose}>Done</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
