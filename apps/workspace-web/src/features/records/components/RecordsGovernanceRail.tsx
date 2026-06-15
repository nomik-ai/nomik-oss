import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { Bot } from 'lucide-react'
import { Button, Icon, Popover, PopoverContent, PopoverTrigger, StateBanner, Tag } from '@nomik/ui'
import { useAutonomy } from '@/features/autonomy/hooks/useAutonomy'
import { AUTONOMY_CLASSES, AUTONOMY_LEVEL_LABEL } from '@/features/autonomy/types'
import { AutonomyDial } from '@/features/autonomy/components/AutonomyDial'
import { useMemberContext } from '@/features/member-context/hooks/useMemberContext'
import { useObjectType } from '../hooks/useRecords'
import { AgentActivityFeed } from './AgentActivityFeed'
import { RecordDetailDrawer } from './RecordDetailDrawer'
import type { RecordActivityItem } from '../api/types'

// next-UX R4 (records agent layer · Phase A — docs/specs/RECORDS-GOVERNANCE-SPEC.md). The in-context
// governance disclosure: how autonomously agents write THIS data, plus the execute-and-log model. Reuses
// the workspace autonomy dial — the `data` class is exactly what RecordsGate.guardWrite consults for record
// writes — so this is the same workspace policy, surfaced where the data lives (owner edits; non-owner gets
// a 403 → read-only via useAutonomy's error). The review/revoke feed (AgentActivityFeed) is embedded below;
// live presence is Phase C.
// UX-D3 (amended): the collapsed form is a TOOLBAR CHIP (bot + level label) opening a popover — the
// disclosure no longer spends a full-width row of the records surface when closed.
const DATA_CLASS = AUTONOMY_CLASSES.find((c) => c.id === 'data')

export function RecordsGovernanceRail({ wsId }: { wsId: string }) {
  const { posture, setLevel, save, dirty, saved, loading, error } = useAutonomy(wsId)
  // The data autonomy dial is owner-set (the PUT is owner + requireHuman). A non-owner reads the posture
  // + the feed, but the dial is shown read-only — predictive, not a reactive 403 on every click.
  const isOwner = useMemberContext().data?.profile.role === 'founder'
  // The feed's "Open record" peek is held HERE (not in the feed) — the popover dismisses on any outside
  // interaction (including clicking the peek), which would unmount feed-held state. Opening a record
  // closes the popover; only one peek owner at a time — the surface's ?r= peek wins if it opens.
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [openRec, setOpenRec] = useState<RecordActivityItem | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  const surfacePeekOpen = !!searchParams.get('r')
  useEffect(() => { if (surfacePeekOpen) setOpenRec(null) }, [surfacePeekOpen])
  if (!DATA_CLASS) return null
  const onOpenRecord = (item: RecordActivityItem) => {
    setPopoverOpen(false)
    // Replace the surface's ?r= peek if one is up — one peek at a time, the newest wins.
    if (surfacePeekOpen) {
      setSearchParams((prev) => { const p = new URLSearchParams(prev); p.delete('r'); p.delete('rv'); return p })
    }
    setOpenRec(item)
  }

  return (
    <>
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Agent autonomy — how autonomously agents write your records"
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
        >
          <Icon icon={Bot} size="xs" className="text-primary" />
          <Tag tone={posture.data === 'auto' ? 'brand' : 'neutral'}>
            {AUTONOMY_LEVEL_LABEL[posture.data]}
          </Tag>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-3">
        <p className="flex items-center gap-2 text-sm font-medium">
          <Icon icon={Bot} size="xs" className="text-primary" /> Agent autonomy
        </p>
        {isOwner ? (
          <>
            <AutonomyDial def={DATA_CLASS} value={posture.data} onChange={(level) => setLevel('data', level)} />
            <p className="mt-1 text-code-xs leading-relaxed text-muted-foreground">
              Agents write records <span className="font-medium text-foreground">execute-and-log</span> — every write shows a
              🤖 marker and lands in the record’s timeline. At <span className="font-medium text-foreground">Auto + notify</span> a
              write isn’t individually revocable; set <span className="font-medium text-foreground">One-click approve</span> to
              review each. Review and revoke individual agent writes below.
            </p>
            {error && <StateBanner tone="error" title="Couldn’t save autonomy" body={error} className="mt-2" />}
            {(dirty || saved) && (
              <div className="mt-2 flex items-center gap-2">
                {dirty && (
                  <Button size="xs" onClick={() => void save()} disabled={loading}>
                    {loading ? 'Saving…' : 'Save'}
                  </Button>
                )}
                {saved && !dirty && <span className="text-code-xs text-muted-foreground">Saved ✓</span>}
              </div>
            )}
          </>
        ) : (
          <p className="mt-2 text-code-xs leading-relaxed text-muted-foreground">
            Agents write records <span className="font-medium text-foreground">execute-and-log</span> — every write shows a
            🤖 marker and lands in the record’s timeline. The autonomy level
            (<span className="font-medium text-foreground">{AUTONOMY_LEVEL_LABEL[posture.data]}</span>) is set by a workspace owner;
            you can review and revoke individual agent writes below.
          </p>
        )}
        <div className="mt-3 max-h-72 overflow-y-auto border-t border-border/60 pt-3">
          <p className="mb-2 text-code-xs font-semibold uppercase tracking-wider text-muted-foreground">Recent agent activity</p>
          <AgentActivityFeed wsId={wsId} onOpenRecord={onOpenRecord} />
        </div>
      </PopoverContent>
    </Popover>
    {openRec && !surfacePeekOpen && (
      <ActivityRecordPeek wsId={wsId} item={openRec} onClose={() => setOpenRec(null)} />
    )}
    </>
  )
}

// Resolve the touched record's type, then reuse the type-bound detail peek — the feed spans ALL object
// types (the per-surface peek is bound to one type; this one isn't). A missing type (deleted since the
// event) or a fetch error dismisses via EFFECT with a toast — never a bare onClose() in render
// (setState-in-render), and never a silent no-op.
function ActivityRecordPeek({ wsId, item, onClose }: { wsId: string; item: RecordActivityItem; onClose: () => void }) {
  const navigate = useNavigate()
  const { data: type, isLoading, isError } = useObjectType(wsId, item.objectType)
  const gone = !isLoading && (isError || !type)
  useEffect(() => {
    if (gone) {
      toast.error('Couldn’t open this record', { description: isError ? 'Something went wrong loading its type.' : `The “${item.objectType}” type no longer exists here.` })
      onClose()
    }
  }, [gone, isError, item.objectType, onClose])
  if (isLoading || gone) return null
  return (
    <RecordDetailDrawer
      wsId={wsId} type={type!} recordId={item.recordId} onClose={onClose}
      // Full page lives on the records browser — one full-view mechanism for the whole app.
      onExpand={() => navigate(`/workspaces/${wsId}/records/${item.objectType}?r=${item.recordId}&rv=full`)}
    />
  )
}
