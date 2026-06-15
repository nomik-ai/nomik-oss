import * as React from "react"
import { X, Plus, ShieldCheck } from "lucide-react"
import { Button } from "./button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./card"
import { Input } from "./input"
import { Label } from "./label"
import { SimpleSelect } from "./simple-select"
import { Checkbox } from "./checkbox"
import { Separator } from "./separator"

// Shared mandate sign form — the single source used by BOTH console-web
// (Mandate Center) and workspace-web (Grants view). PURE presentational: it
// takes the agent list + an onSign handler and owns only its own field state;
// no data fetching, no API, no app imports. The SAFETY FLOOR (cap + window +
// currency + named-payee allowlist) is mirrored here for inline feedback, but
// the server (MANDATE_CREATE_SCHEMA) is the real guard. `verb` is intentionally
// not exposed — a money POST classifies as 'write' (the backend default).

export type MandateWindowKind = "day" | "week" | "month"

/** The values the form emits on submit — matches the workspaces-api
 *  POST /mandates contract (agentId is the operator-facing agent metadata id). */
export interface MandateFormSubmit {
  agentId: string
  connectorKind: string
  actionName: string
  amountCap: number
  windowCap: number
  windowKind: MandateWindowKind
  currency: string
  payeeMatch: { mode: "allowlist"; payees: string[] }
}

export interface SignMandateFormProps {
  /** Agents the operator can authorize (app maps its own roster to {id,name}). */
  agents: ReadonlyArray<{ id: string; name: string }>
  onSign: (body: MandateFormSubmit) => Promise<void>
  submitting?: boolean
  /** Server/submit error to surface under the form. */
  errorMessage?: string | null
  onCancel?: () => void
}

// Mandate-capable connectors (those whose adapter implements classifyAmount).
// REST-passthrough rails expose one generic 'request' action; Stripe's is 'api'.
const MONEY_CONNECTORS: ReadonlyArray<{ kind: string; label: string; defaultAction: string }> = [
  { kind: "qonto", label: "Qonto", defaultAction: "request" },
  { kind: "wise", label: "Wise", defaultAction: "request" },
  { kind: "revolut", label: "Revolut Business", defaultAction: "request" },
  { kind: "mercury", label: "Mercury", defaultAction: "request" },
  { kind: "brex", label: "Brex", defaultAction: "request" },
  { kind: "ramp", label: "Ramp", defaultAction: "request" },
  { kind: "stripe", label: "Stripe", defaultAction: "api" },
]
const WINDOW_KINDS: ReadonlyArray<{ value: MandateWindowKind; label: string }> = [
  { value: "day", label: "per day" },
  { value: "week", label: "per week" },
  { value: "month", label: "per month" },
]

export function SignMandateForm({ agents, onSign, submitting, errorMessage, onCancel }: SignMandateFormProps) {
  const [agentId, setAgentId] = React.useState("")
  const [connectorKind, setConnectorKind] = React.useState("")
  const [actionName, setActionName] = React.useState("")
  const [amountCap, setAmountCap] = React.useState("")
  const [currency, setCurrency] = React.useState("EUR")
  const [windowCap, setWindowCap] = React.useState("")
  const [windowKind, setWindowKind] = React.useState<MandateWindowKind>("week")
  const [payees, setPayees] = React.useState<string[]>([""])
  const [authorized, setAuthorized] = React.useState(false)
  const [localError, setLocalError] = React.useState<string | null>(null)

  const onConnectorChange = (kind: string) => {
    setConnectorKind(kind)
    const meta = MONEY_CONNECTORS.find((c) => c.kind === kind)
    if (meta && !actionName.trim()) setActionName(meta.defaultAction)
  }

  const cleanPayees = payees.map((p) => p.trim()).filter(Boolean)
  const amount = Number(amountCap)
  const windowAmount = Number(windowCap)
  const valid =
    !!agentId && !!connectorKind && !!actionName.trim() &&
    amount > 0 && windowAmount > 0 && !!currency.trim() && cleanPayees.length > 0

  const setPayee = (i: number, v: string) => setPayees((p) => p.map((x, j) => (j === i ? v : x)))
  const addPayee = () => setPayees((p) => [...p, ""])
  const removePayee = (i: number) => setPayees((p) => (p.length === 1 ? p : p.filter((_, j) => j !== i)))

  const submit = async () => {
    setLocalError(null)
    if (!valid) {
      setLocalError("Cap, window, currency and at least one payee are all required.")
      return
    }
    try {
      await onSign({
        agentId,
        connectorKind,
        actionName: actionName.trim(),
        amountCap: amount,
        windowCap: windowAmount,
        windowKind,
        currency: currency.trim().toUpperCase(),
        payeeMatch: { mode: "allowlist", payees: cleanPayees },
      })
    } catch {
      /* errorMessage prop surfaces below — keep the form open to retry */
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Sign a spend mandate</CardTitle>
        <CardDescription>
          Authorize an agent to pay autonomously — bounded per payment, per window, and to named payees only.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="m-agent">Agent</Label>
            <SimpleSelect
              id="m-agent" value={agentId} onValueChange={setAgentId} placeholder="Pick an agent…"
              options={agents.map((a) => ({ value: a.id, label: a.name }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="m-conn">Connector</Label>
            <SimpleSelect
              id="m-conn" value={connectorKind} onValueChange={onConnectorChange} placeholder="Pick a money connector…"
              options={MONEY_CONNECTORS.map((c) => ({ value: c.kind, label: c.label }))}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="m-action">Action</Label>
          <Input id="m-action" value={actionName} onChange={(e) => setActionName(e.target.value)} placeholder="request" />
          <p className="text-xs text-muted-foreground">The connector action that moves money (e.g. <code>request</code>, <code>api</code>).</p>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="m-amount">Per payment ≤</Label>
            <Input id="m-amount" type="number" min="0" step="0.01" value={amountCap} onChange={(e) => setAmountCap(e.target.value)} placeholder="500" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="m-cur">Currency</Label>
            <Input id="m-cur" value={currency} onChange={(e) => setCurrency(e.target.value)} placeholder="EUR" maxLength={3} />
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="m-window">Per window ≤</Label>
            <Input id="m-window" type="number" min="0" step="0.01" value={windowCap} onChange={(e) => setWindowCap(e.target.value)} placeholder="2000" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="m-wkind">Window</Label>
            <SimpleSelect
              id="m-wkind" value={windowKind} onValueChange={(v) => setWindowKind(v as MandateWindowKind)}
              options={WINDOW_KINDS.map((w) => ({ value: w.value, label: w.label }))}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label>Payee allowlist</Label>
          <p className="text-xs text-muted-foreground">The agent may pay ONLY these payees. At least one required.</p>
          <div className="space-y-2">
            {payees.map((p, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input value={p} onChange={(e) => setPayee(i, e.target.value)} placeholder="URSSAF · IBAN · payee name" />
                <Button type="button" variant="ghost" size="icon" onClick={() => removePayee(i)} disabled={payees.length === 1} aria-label="Remove payee">
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={addPayee}>
              <Plus className="h-4 w-4 mr-1" /> Add payee
            </Button>
          </div>
        </div>

        <Separator />

        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <Checkbox checked={authorized} onCheckedChange={(c) => setAuthorized(c === true)} className="mt-0.5" />
          <span>I authorize this standing spend. The agent may pay the listed payees up to these caps without asking me each time.</span>
        </label>

        {(() => {
          const msg = localError ?? (errorMessage || null)
          return msg ? <p className="text-sm text-destructive">{msg}</p> : null
        })()}

        <div className="flex items-center gap-3">
          <Button onClick={submit} disabled={!authorized || !valid || !!submitting}>
            <ShieldCheck className="h-4 w-4 mr-1" /> {submitting ? "Signing…" : "Sign mandate"}
          </Button>
          {onCancel && <Button variant="ghost" onClick={onCancel} disabled={!!submitting}>Cancel</Button>}
        </div>
      </CardContent>
    </Card>
  )
}
