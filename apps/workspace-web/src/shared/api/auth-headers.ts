import { getActiveWorkspaceId } from '@/features/auth/activeWorkspace'

// BFF (topology B2): auth rides the httpOnly session cookie (sent via the
// fetchAuthed shim's credentials:'include') — there is no Authorization header
// to add. This helper now only stamps the active workspace as `X-Workspace-Id`.
// Callers that set X-Workspace-Id explicitly win — incoming `headers` spread last.
export function withAuth(headers: HeadersInit = {}): HeadersInit {
  const workspaceId = getActiveWorkspaceId()
  const base: Record<string, string> = {}
  if (workspaceId) base['X-Workspace-Id'] = workspaceId
  return { ...base, ...(headers as Record<string, string>) }
}
