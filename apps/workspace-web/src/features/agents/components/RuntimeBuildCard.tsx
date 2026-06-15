import { useState } from 'react'
import { Box, Check, AlertTriangle, ChevronDown, Copy } from 'lucide-react'
import { Dot, Icon, Tag, TooltipHint, cn } from '@nomik/ui'
import type { ImageIdentity } from '../dashboardTypes'

interface RuntimeBuildCardProps {
  image?: ImageIdentity
  latestImage?: ImageIdentity
  isLatest?: boolean
  agentAlias: string
}

const DISPLAY_DATE = (iso: string): string => {
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
  } catch {
    return iso
  }
}

const IS_SENTINEL = (id: ImageIdentity): boolean =>
  id.semver === '0.0.0' || id.gitSha === 'unknown' || id.builtAt.startsWith('1970-')

/**
 * AGENT-RUNTIME-IMAGE-VERSIONING.md §9.1 — the workspace-web profile surface for
 * the sandbox runtime image. Renders a five-field identity (semver + gitSha +
 * builtAt + digest + ref) with a drift indicator and a clipboard handle for
 * filing bug reports. Three states: identified-current, identified-outdated,
 * and unknown (no identity captured yet — the worker hasn't reported AND host-
 * side inspect failed).
 */
export function RuntimeBuildCard({ image, latestImage, isLatest, agentAlias }: RuntimeBuildCardProps) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)

  const onCopy = async () => {
    if (!image) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(image, null, 2))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch {
      /* clipboard may be blocked in some contexts; no fallback needed */
    }
  }

  if (!image) {
    return (
      <div className="rounded-lg border bg-card p-3">
        <div className="flex items-center gap-1.5 text-code-xs text-muted-foreground uppercase tracking-wide">
          <Icon icon={Box} size="xs" /> Runtime build
        </div>
        <div className="mt-1 text-sm text-muted-foreground">Unknown — waiting for {agentAlias} to report its image identity.</div>
        <div className="mt-1 text-code-xs text-muted-foreground">A freshly-created sandbox normally reports within a second of boot.</div>
      </div>
    )
  }

  const sentinel = IS_SENTINEL(image)
  const outdated = isLatest === false
  const tone = sentinel || outdated ? 'warn' : 'ok'
  const dotClass = tone === 'warn' ? 'bg-warning' : 'bg-success'

  return (
    <div className={cn('rounded-lg border bg-card p-3', tone === 'warn' && 'border-warning/40')}>
      <div className="flex items-center gap-1.5 text-code-xs text-muted-foreground uppercase tracking-wide">
        <Icon icon={Box} size="xs" /> Runtime build
      </div>

      <div className="mt-1.5 flex items-center gap-2 flex-wrap">
        <Tag mono tone={outdated || sentinel ? 'warning' : 'brand'}>
          <Dot size="sm" className={cn('mr-1.5', dotClass)} />
          {image.semver}+{image.gitSha}
        </Tag>
        <span className="text-code-xs text-muted-foreground">{DISPLAY_DATE(image.builtAt)}</span>
        {sentinel && (
          <TooltipHint label="The image was built without proper build-args — this signals a broken build pipeline. Run scripts/agents/rebuild-recreate.sh and recreate the agent.">
            <Tag tone="warning" className="inline-flex items-center gap-1">
              <Icon icon={AlertTriangle} size="xs" /> unstamped build
            </Tag>
          </TooltipHint>
        )}
        {outdated && !sentinel && latestImage && (
          <TooltipHint label={`Latest built image is ${latestImage.semver}+${latestImage.gitSha} (${DISPLAY_DATE(latestImage.builtAt)}). Recreate this agent to upgrade.`}>
            <Tag tone="warning" className="inline-flex items-center gap-1">
              <Icon icon={AlertTriangle} size="xs" /> outdated · latest {latestImage.semver}+{latestImage.gitSha}
            </Tag>
          </TooltipHint>
        )}
        {!outdated && !sentinel && (
          <Tag tone="success" className="inline-flex items-center gap-1">
            <Icon icon={Check} size="xs" /> up to date
          </Tag>
        )}
      </div>

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="mt-2 inline-flex items-center gap-1 text-code-xs text-muted-foreground hover:text-foreground"
        aria-expanded={open}
      >
        <Icon icon={ChevronDown} size="xs" className={cn('transition-transform', open && 'rotate-180')} />
        {open ? 'Hide details' : 'Show details'}
      </button>

      {open && (
        <div className="mt-2 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-code-xs font-mono">
          <span className="text-muted-foreground">semver</span>   <span className="break-all">{image.semver}</span>
          <span className="text-muted-foreground">gitSha</span>   <span className="break-all">{image.gitSha}</span>
          <span className="text-muted-foreground">builtAt</span>  <span className="break-all">{image.builtAt}</span>
          <span className="text-muted-foreground">digest</span>   <span className="break-all">{image.digest}</span>
          <span className="text-muted-foreground">ref</span>      <span className="break-all">{image.ref}</span>
          {latestImage && outdated && (
            <>
              <span className="text-muted-foreground mt-2">latest digest</span>
              <span className="break-all mt-2">{latestImage.digest}</span>
            </>
          )}
          <div className="col-span-2 mt-2">
            <button
              type="button"
              onClick={onCopy}
              className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 hover:bg-accent"
            >
              <Icon icon={copied ? Check : Copy} size="xs" /> {copied ? 'Copied' : 'Copy full identity'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
