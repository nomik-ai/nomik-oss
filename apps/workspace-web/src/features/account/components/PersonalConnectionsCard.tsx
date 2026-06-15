// 🟦 PRESENTATION — CONNECTOR-PRINCIPAL-BINDING §11.1 — "Personal connections" (/v1/me/connections).
//
// The cross-workspace view of the connector bindings that belong to ME (bound_principal_id = me),
// not the workspace. These are the connections an agent uses when it acts ON MY BEHALF — "fetch my
// email" reads MINE, never a colleague's. Listed across every workspace I'm a member of, each with a
// one-click Disconnect (the token is destroyed; agents there immediately stop acting as me).

import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Building2, Plug, Trash2 } from 'lucide-react'
import {
  Alert, AlertDescription,
  Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
  EmptyState, Icon, LoadingState, Spinner,
} from '@nomik/ui'
import { connectionsApi } from '@/features/connectors/manage/api/connectionsApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'

const KIND_LABEL: Record<string, string> = {
  google_workspace: 'Google Workspace',
  slack: 'Slack',
  github: 'GitHub',
}

export function PersonalConnectionsCard() {
  const queryClient = useQueryClient()
  const [error, setError] = useState('')

  const connectionsQuery = useQuery({
    queryKey: ['me-connections'],
    queryFn: connectionsApi.listPersonalConnections,
    staleTime: 30_000,
  })

  const disconnect = useMutation({
    mutationFn: (id: string) => connectionsApi.disconnectPersonalConnection(id),
    onSuccess: () => {
      setError('')
      queryClient.invalidateQueries({ queryKey: ['me-connections'] })
    },
    onError: (err) => setError(extractApiErrorMessage(err)),
  })

  const connections = connectionsQuery.data ?? []

  // frame 49 — group an account (kind + label) and show its reach ("used in N spaces"), instead of a
  // flat row per (account × workspace). Each space keeps its own Disconnect (a personal binding lives
  // in one workspace with its own token — granularity must survive the grouping).
  const groups = useMemo(() => {
    const map = new Map<string, { key: string; kind: string; label?: string | null; items: typeof connections }>()
    for (const c of connections) {
      const key = `${c.kind}::${c.label ?? ''}`
      const g = map.get(key) ?? { key, kind: c.kind, label: c.label, items: [] }
      g.items.push(c)
      map.set(key, g)
    }
    return [...map.values()]
  }, [connections])

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Icon icon={Plug} size="md" />
          Personal connections
        </CardTitle>
        <CardDescription>
          Connections bound to you across your workspaces. Agents use these only when acting on your
          behalf — no other member can use them. Disconnecting destroys the stored token immediately.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {connectionsQuery.isLoading ? (
          <LoadingState label="Loading connections…" block />
        ) : connections.length === 0 ? (
          <EmptyState
            variant="bare"
            title="No personal connections yet"
            description="Connections appear here when an agent acts on your behalf."
          />
        ) : (
          <ul className="space-y-3">
            {groups.map((g) => (
              <li key={g.key}>
                <Card padding="compact" className="rounded-md border-border shadow-none">
                  <div className="mb-1 flex flex-wrap items-center gap-x-1.5">
                    <span className="text-sm font-medium">{KIND_LABEL[g.kind] ?? g.kind}</span>
                    {/* label discriminates a principal's multiple accounts of one kind (the provider
                        email isn't captured yet — installed_for §5.3 follow-up). */}
                    {g.label ? <span className="text-sm font-normal text-muted-foreground">· {g.label}</span> : null}
                    <span className="text-xs text-muted-foreground">· used in {g.items.length} space{g.items.length === 1 ? '' : 's'}</span>
                  </div>
                  <ul className="divide-y divide-border/40">
                    {g.items.map((c) => (
                      <li key={c.id} className="flex items-center gap-3 py-1.5">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
                          <Icon icon={Building2} size="xs" className="shrink-0" />
                          <span className="truncate">
                            {c.workspaceName}
                            {c.lastUsedAt ? ` · last used ${new Date(c.lastUsedAt).toLocaleDateString()}` : ''}
                          </span>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => disconnect.mutate(c.id)}
                          disabled={disconnect.isPending && disconnect.variables === c.id}
                          aria-label={`Disconnect ${KIND_LABEL[c.kind] ?? c.kind} in ${c.workspaceName}`}
                        >
                          {disconnect.isPending && disconnect.variables === c.id ? (
                            <Spinner size="sm" />
                          ) : (
                            <Icon icon={Trash2} size="sm" />
                          )}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}
