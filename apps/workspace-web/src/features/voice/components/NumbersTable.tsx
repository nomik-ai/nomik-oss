// 🟦 PRESENTATION — Provisioned voice numbers table.
//
// Reads GET /v1/voice/numbers (active numbers). Each row shows e164, label, an
// editable default-agent picker (PATCH /v1/voice/numbers/:id), status, and a
// Release action (POST /v1/voice/numbers/:id/release) behind a confirm dialog.

import { PhoneOff } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Badge,
  Button,
  Icon,
  SimpleSelect,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableEmpty,
  TableHead,
  TableHeader,
  TableRow,
} from '@nomik/ui'
import { useReleaseNumber, useUpdateVoiceNumber } from '../hooks/useVoice'
import type { VoiceNumber } from '../api/voiceApi'
import type { Agent } from '@/shared/types/agent'

interface NumbersTableProps {
  workspaceId: string
  numbers: VoiceNumber[]
  agents: Agent[]
  /** Row → open the number detail peek (inline-edit its label). Makes rows clickable. */
  onOpen?: (id: string) => void
}

// Radix forbids an empty-string item value; use a sentinel for "no default
// agent" and map it back to `null` (clear) on the PATCH.
const NO_AGENT = '__none__'

function statusVariant(status: string): 'success' | 'warning' | 'secondary' {
  if (status === 'active') return 'success'
  if (status === 'suspended') return 'warning'
  return 'secondary'
}

export function NumbersTable({ workspaceId, numbers, agents, onOpen }: NumbersTableProps) {
  const release = useReleaseNumber(workspaceId)
  const updateNumber = useUpdateVoiceNumber(workspaceId)

  const agentOptions = [
    { value: NO_AGENT, label: 'No default agent' },
    ...agents.map((a) => ({ value: a.id, label: a.name })),
  ]

  const onAgentChange = (numberId: string, value: string) => {
    updateNumber.mutate({
      id: numberId,
      input: { default_agent_id: value === NO_AGENT ? null : value },
    })
  }

  return (
    <Table resizable storageKey="colw:voice-numbers">
      <TableHeader>
        <TableRow>
          <TableHead>Number</TableHead>
          <TableHead>Label</TableHead>
          <TableHead>Default agent</TableHead>
          <TableHead>Status</TableHead>
          <TableHead className="text-right">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {numbers.length === 0 ? (
          <TableEmpty
            colSpan={5}
            icon={<Icon icon={PhoneOff} size="xl" />}
            title="No numbers yet"
            description="Provision a phone number to start receiving and placing calls."
          />
        ) : (
          numbers.map((n) => (
            <TableRow
              key={n.id}
              onClick={onOpen ? () => onOpen(n.id) : undefined}
              className={onOpen ? 'cursor-pointer' : undefined}
            >
              <TableCell className="font-mono">{n.e164}</TableCell>
              <TableCell>{n.label ?? '—'}</TableCell>
              {/* Interactive cell — stop the click from also opening the row's detail peek. */}
              <TableCell onClick={(e) => e.stopPropagation()}>
                <SimpleSelect
                  aria-label={`Default agent for ${n.e164}`}
                  className="h-8 text-xs"
                  options={agentOptions}
                  value={n.default_agent_id ?? NO_AGENT}
                  onValueChange={(value) => onAgentChange(n.id, value)}
                  disabled={n.status !== 'active' || updateNumber.isPending}
                />
              </TableCell>
              <TableCell>
                <Badge variant={statusVariant(n.status)} size="sm" className="capitalize">
                  {n.status}
                </Badge>
              </TableCell>
              <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button variant="ghost" size="sm" disabled={n.status !== 'active'}>
                      Release
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Release {n.e164}?</AlertDialogTitle>
                      <AlertDialogDescription>
                        The number stops routing calls and its LiveKit trunks are torn down. This
                        cannot be undone — you would need to provision the number again.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel disabled={release.isPending}>Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={(e) => {
                          e.preventDefault()
                          release.mutate(n.id)
                        }}
                        disabled={release.isPending}
                      >
                        {release.isPending && (
                          <Spinner size="sm" className="mr-2" />
                        )}
                        Release
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </TableCell>
            </TableRow>
          ))
        )}
      </TableBody>
    </Table>
  )
}
