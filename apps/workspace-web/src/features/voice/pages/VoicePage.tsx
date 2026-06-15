// 🟦 PRESENTATION — Voice tab.
//
// Three sections, all wired to services/workspaces-api/src/modules/voice:
//   1. Numbers      — GET /v1/voice/numbers + Provision (POST) + Release.
//   2. Place a call — POST /v1/calls (outbound).
//   3. Recent calls — GET /v1/calls.
//
// Default-agent assignment is set at provision time (the provision modal's agent
// select) AND editable inline afterward — NumbersTable has a live picker backed by
// PATCH /v1/voice/numbers/:id (commit faedaedc, useUpdateVoiceNumber). Mirrors
// features/connectors/IntegrationsIndex: workspace resolved from the store at the
// page boundary, React Query for data, a transparent Dialog ModalShell for cards.

import { useState, type ReactNode } from 'react'
import { Phone, Plus, PhoneOutgoing } from 'lucide-react'
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogTitle,
  Icon,
  LoadingState,
  PageHeader,
  StateBanner,
} from '@nomik/ui'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { useAgents } from '@/features/agents/manage/hooks/useAgents'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useDetailParam } from '@/shared/resource-view'
import { useCalls, useVoiceNumbers } from '../hooks/useVoice'
import { NumbersTable } from '../components/NumbersTable'
import { CallsTable } from '../components/CallsTable'
import { VoiceCallDetail, VoiceNumberDetail } from '../components/VoiceDetailPanels'
import { ProvisionNumberModal } from '../components/ProvisionNumberModal'
import { PlaceCallModal } from '../components/PlaceCallModal'

/** Centers an inline setup card in a real overlay (backdrop · focus-trap · Esc ·
 *  click-outside) — mirrors IntegrationsIndex.ModalShell so the provision/call
 *  cards stay the visible panel inside a transparent Dialog. */
function ModalShell({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent hideClose className="max-w-lg border-0 bg-transparent p-0 shadow-none">
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}

export function VoicePage() {
  const { currentWorkspace } = useWorkspaceStore()
  if (!currentWorkspace) {
    return (
      <StateBanner tone="info" title="No workspace selected" body="Select a workspace to manage voice numbers and calls." />
    )
  }
  return <VoiceBody workspaceId={currentWorkspace.id} />
}

function VoiceBody({ workspaceId }: { workspaceId: string }) {
  const numbers = useVoiceNumbers(workspaceId)
  const calls = useCalls(workspaceId)
  const { agents } = useAgents()

  const [provisionOpen, setProvisionOpen] = useState(false)
  const [placeCallOpen, setPlaceCallOpen] = useState(false)

  // URL-addressable detail peeks (?number=<id> · ?call=<id>) — shareable, Back closes.
  const numberParam = useDetailParam('number')
  const callParam = useDetailParam('call')

  const numberRows = numbers.data ?? []
  const callRows = calls.data ?? []

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Phone}
        title="Voice"
        description="Provision phone numbers, route inbound calls to your agents, and place outbound calls."
        actions={
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setPlaceCallOpen(true)}>
              <Icon icon={PhoneOutgoing} className="mr-2" size="sm" />
              Place call
            </Button>
            <Button variant="default" onClick={() => setProvisionOpen(true)}>
              <Icon icon={Plus} className="mr-2" size="sm" />
              Provision number
            </Button>
          </div>
        }
      />

      <ModalShell open={provisionOpen} onClose={() => setProvisionOpen(false)} title="Provision a phone number">
        <ProvisionNumberModal
          workspaceId={workspaceId}
          agents={agents}
          onClose={() => setProvisionOpen(false)}
          onSuccess={() => setProvisionOpen(false)}
        />
      </ModalShell>

      <ModalShell open={placeCallOpen} onClose={() => setPlaceCallOpen(false)} title="Place an outbound call">
        <PlaceCallModal
          workspaceId={workspaceId}
          numbers={numberRows}
          agents={agents}
          onClose={() => setPlaceCallOpen(false)}
          onSuccess={() => setPlaceCallOpen(false)}
        />
      </ModalShell>

      {/* Section 1 — Numbers. */}
      <Card>
        <CardHeader>
          <CardTitle>Numbers</CardTitle>
          <CardDescription>Phone numbers provisioned to this workspace.</CardDescription>
        </CardHeader>
        <CardContent>
          {numbers.isLoading && <LoadingState label="Loading numbers…" />}
          {numbers.isError && (
            <StateBanner
              tone="error"
              title="Couldn't load numbers"
              body={extractApiErrorMessage(numbers.error)}
              action={{ label: 'Retry', onClick: () => void numbers.refetch() }}
            />
          )}
          {!numbers.isLoading && !numbers.isError && (
            <NumbersTable workspaceId={workspaceId} numbers={numberRows} agents={agents} onOpen={numberParam.open} />
          )}
        </CardContent>
      </Card>

      {/* Section 2 — Recent calls. */}
      <Card>
        <CardHeader>
          <CardTitle>Recent calls</CardTitle>
          <CardDescription>The 100 most recent inbound and outbound calls.</CardDescription>
        </CardHeader>
        <CardContent>
          {calls.isLoading && <LoadingState label="Loading calls…" />}
          {calls.isError && (
            <StateBanner
              tone="error"
              title="Couldn't load calls"
              body={extractApiErrorMessage(calls.error)}
              action={{ label: 'Retry', onClick: () => void calls.refetch() }}
            />
          )}
          {!calls.isLoading && !calls.isError && <CallsTable calls={callRows} agents={agents} onOpen={callParam.open} />}
        </CardContent>
      </Card>

      {/* Detail peeks — the first show/edit surface for a number/call (shared resource-view kit). */}
      <VoiceNumberDetail numbers={numberRows} agents={agents} workspaceId={workspaceId} param={numberParam} loading={numbers.isLoading} />
      <VoiceCallDetail calls={callRows} agents={agents} param={callParam} loading={calls.isLoading} />
    </div>
  )
}
