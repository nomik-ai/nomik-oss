export const STORAGE_KEYS = {
  drafts: 'agentChat.drafts',
  unread: 'agentChat.lastRead',
  readAt: 'agentChat.readAt',
  sidebarPrefs: 'agentChat.sidebarPrefs',
  threadReads: 'agentChat.threadReads',
  threadWidth: 'agentChat.threadWidth',
  widgetWidth: 'agentChat.widgetWidth',
  activeWorkspace: 'agentworkspace.activeWorkspace',
  terminalSessions: 'agentworkspace.terminalSessions',
  workspaceEditDrafts: 'agentworkspace.workspaceEditDrafts',
  workspacePanelWidth: 'agentworkspace.workspacePanelWidth',
  sidebarWidth: 'agentworkspace.sidebarWidth',
  memberContextBroadcast: 'agentworkspace.memberContextBroadcast',
  ssoBounceAttempts: 'agentworkspace.ssoBounceAttempts',
  commandPaletteRecents: 'agentChat.commandPalette.recents',
  // Timestamp of the last auto-reload triggered by a failed lazy-chunk import
  // (a stale tab whose hashed chunk a newer deploy deleted). Debounces the
  // reload so a genuinely-missing chunk can't loop. See lazyWithReload.ts.
  chunkReloadAt: 'agentworkspace.chunkReloadAt',
} as const
