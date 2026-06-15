import { Link } from 'react-router'
import { ShieldCheck } from 'lucide-react'
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, PageHeader, LoadingState, StateBanner, StatusChip } from '@nomik/ui'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { AutonomyEditor } from '../components/AutonomyEditor'
import { useAutonomy } from '../hooks/useAutonomy'

export function AutonomyPage() {
  const { currentWorkspace } = useWorkspaceStore()
  const { posture, setLevel, save, dirty, saved, loading, error } = useAutonomy(currentWorkspace?.id)

  if (!currentWorkspace) {
    return (
      <div className="space-y-3">
        <PageHeader
          icon={ShieldCheck}
          title="Autonomy"
          description={<>Select a workspace first. <Link to="/workspaces" className="text-primary underline">Workspaces</Link></>}
        />
      </div>
    )
  }

  if (loading && !dirty) {
    return <LoadingState block label="Loading autonomy settings…" />
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={ShieldCheck}
        title="Autonomy"
        description={
          <>
            How far agents in <span className="font-medium">{currentWorkspace.name}</span> can act on
            their own, per class of action. The Nomik proposes a posture; you decide.
          </>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Action classes</CardTitle>
          <CardDescription>
            Suggest only → one-click approve → auto with notify. Money, releases and data default
            cautious.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <AutonomyEditor posture={posture} onChange={setLevel} />
        </CardContent>
      </Card>

      <div className="flex items-center gap-3">
        <Button variant="default" onClick={save} disabled={!dirty || loading}>
          {loading ? 'Saving…' : 'Save posture'}
        </Button>
        {saved && !dirty && !error && <StatusChip status="ok" label="Saved" />}
        {error && <StateBanner tone="error" title="Couldn't save" body={error} action={{ label: 'Retry', onClick: save }} />}
      </div>
    </div>
  )
}
