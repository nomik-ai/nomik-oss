import { useNavigate } from 'react-router'
import { Building2, X } from 'lucide-react'
import { Button, Card, CardContent, Icon } from '@nomik/ui'
import { useOrgTippingPoint } from '../hooks/useOrgTippingPoint'

// next-UX P5 (frame 11) — the lazy-org tipping-point offer. ONE dismissible prompt at the natural
// moment (a 2nd team space, or a roster crossing ~8). "Not now" is a true no-op that fully preserves
// the single-workspace world; "Group into an organization" opens the org surface (create/attach).
// The billing-lifting auto-promote (POST /organizations/:id/promote) is Session B / P6's to wire —
// this offer routes to the existing org create/attach flow, which works today.
export function OrgTippingPointPrompt() {
  const navigate = useNavigate()
  const { show, reason, markHandled } = useOrgTippingPoint()
  if (!show) return null

  const lead = reason === 'spaces'
    ? "You're working across multiple spaces."
    : "Your team is growing."

  return (
    <Card className="border-signature/40 bg-signature-tint/20">
      <CardContent className="flex items-start gap-3 p-4">
        <Icon icon={Building2} size="sm" className="mt-0.5 shrink-0 text-signature" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{lead} Group them into an organization?</p>
          <p className="mt-0.5 text-code-xs text-muted-foreground">
            One roster, one bill, and a roll-up across every space. You can keep working exactly as you do now — this is optional.
          </p>
          <div className="mt-2.5 flex items-center gap-2">
            <Button size="sm" onClick={() => { markHandled(); navigate('/organizations') }}>
              Group into an organization
            </Button>
            <Button size="sm" variant="ghost" onClick={markHandled}>Not now</Button>
          </div>
        </div>
        <Button
          type="button" variant="ghost" size="icon-xs"
          aria-label="Dismiss" title="Not now"
          className="-mr-1 -mt-1 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={markHandled}
        >
          <Icon icon={X} size="xs" />
        </Button>
      </CardContent>
    </Card>
  )
}
