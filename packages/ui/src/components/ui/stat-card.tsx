import * as React from "react"
import type { LucideIcon } from "lucide-react"
import { Icon } from "./icon"
import { Card, CardContent } from "./card"
import { cn } from "../../utils/cn"

// KPI tile — number + label + optional icon + optional delta indicator.
// Replaces 4+ sites that hand-roll `CardHeader + flex-row + Number`.
//
// Wraps Card internally so callers don't have to remember the shell:
//   <StatCard label="Total agents" value={42} icon={Bot} />
//   <StatCard label="Last 7 days" value="$2,340" delta={{ value: "+12%", tone: "positive" }} />
export interface StatCardProps {
  label: React.ReactNode
  value: React.ReactNode
  icon?: LucideIcon
  delta?: {
    value: React.ReactNode
    tone?: "positive" | "negative" | "neutral"
  }
  className?: string
}

const DELTA_TONE: Record<NonNullable<NonNullable<StatCardProps["delta"]>["tone"]>, string> = {
  positive: "text-positive",
  negative: "text-destructive",
  neutral:  "text-muted-foreground",
}

export function StatCard({ label, value, icon, delta, className }: StatCardProps) {
  return (
    <Card className={className}>
      <CardContent className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide truncate">
              {label}
            </p>
            <p className="text-2xl font-semibold leading-none tracking-tight tabular-nums">
              {value}
            </p>
          </div>
          {icon && (
            <div className="text-muted-foreground shrink-0">
              <Icon icon={icon} size="md" />
            </div>
          )}
        </div>
        {delta && (
          <p className={cn("mt-2 text-xs", DELTA_TONE[delta.tone ?? "neutral"])}>
            {delta.value}
          </p>
        )}
      </CardContent>
    </Card>
  )
}
