// Imperative open-state for the chat-inline connector flow.
//
// Any MessageRow can click a `card.connect` action — we don't want every row
// to render its own modal, and we don't want to thread an `onConnect` prop
// through the whole chat tree. The store lets MessageRow.handleWidgetAction
// fire `openPaste({...})`, and the singleton <ConnectorActionHost /> mounted
// at App.tsx renders the modal.
//
// `target` is the action target the widget producer declared (path the
// modal POSTs to). Passing the path through the store rather than
// hard-coding it on the modal honors the @nomik/widgets `actions` map
// contract — the producer decides the route, the host renders the shell.

import { create } from 'zustand'

export interface ConnectorActionTarget {
  /** Action target path declared by the widget producer in
   *  doc.actions[actionId].path (e.g. /v1/workspaces/.../connectors/anthropic/connections). */
  path: string
}

interface PasteFlow {
  kind: 'paste'
  /** Connector kind from the card.connect block (e.g. 'anthropic', 'github'). */
  connector: string
  displayName: string
  target: ConnectorActionTarget
}

/** A user-token kind (Gmail/GitHub/Slack) raised by an AGENT — the agent will
 *  USE it, so it must be a SHARED workspace binding (an autonomous workflow
 *  can't use a personal token; D-CPB-19). Workspace-scoping a personal token is
 *  a loud, acknowledged act, so the host shows a consent dialog before the
 *  OAuth popup. */
interface WorkspaceConsentFlow {
  kind: 'workspace-consent'
  connector: string
  displayName: string
  target: ConnectorActionTarget
}

type ActionFlow = PasteFlow | WorkspaceConsentFlow

interface ConnectorActionState {
  /** Null when no flow is in progress; populated when the user clicked a
   *  card.connect cta and the host should render the modal. */
  flow: ActionFlow | null
  openPaste: (args: { connector: string; displayName: string; target: ConnectorActionTarget }) => void
  openWorkspaceConsent: (args: { connector: string; displayName: string; target: ConnectorActionTarget }) => void
  close: () => void
}

export const useConnectorActionStore = create<ConnectorActionState>((set) => ({
  flow: null,
  openPaste: ({ connector, displayName, target }) =>
    set({ flow: { kind: 'paste', connector, displayName, target } }),
  openWorkspaceConsent: ({ connector, displayName, target }) =>
    set({ flow: { kind: 'workspace-consent', connector, displayName, target } }),
  close: () => set({ flow: null }),
}))
