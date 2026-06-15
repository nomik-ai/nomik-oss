import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Users, Check, Camera } from 'lucide-react'
import { cn, Spinner, Icon, Tag, Input, Button, StateBanner } from '@nomik/ui'
import { AvatarUploader } from '@nomik/ui/patterns'
import { Avatar } from '@/shared/components/ui/avatar'
import { authApi } from '@/features/auth/api/authApi'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { getOperatorId } from '@/features/auth/operator'
import { getActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '@/features/agents/lib/queryKeys'
import { useMemberContext, useMarkOnboarded } from '../hooks/useMemberContext'
import { AutonomyDial } from './AutonomyDial'
import { OracleModelOfYou } from './OracleModelOfYou'
import { StarterContextCard } from './StarterContextCard'

// Profile settings — photo + display name (lives under the Settings tab, reached via the account
// menu → Settings). The display name writes through accounts-api (PUT /v1/auth/profile), which
// mirrors to identity.principals; the photo uploads to POST /v1/auth/profile/avatar (sharp re-encode
// → WebP). Both update the auth store + invalidate member-context so the header refreshes. Chat
// name labels are resolved server-side from the JWT display name (runtime-api recordHuman →
// aliasOf), so after a rename we force a token refresh — which re-reads the fresh display_name
// from the DB into the access token — then refetch chat history so already-stamped messages
// (mine and others') relabel to the new name. Without the refresh, the stale token keeps
// re-stamping the old name on every request and past messages never converge.
function ProfileSettings({ value }: { value: string }) {
  const qc = useQueryClient()
  const operatorId = getOperatorId()
  const avatarUrl = useAuthStore((s) => s.user?.avatar_url) ?? null

  const [draft, setDraft] = useState(value)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  // Keep the field in sync when the canonical value changes elsewhere (e.g. a sibling tab edit).
  useEffect(() => { setDraft(value) }, [value])

  // Avatar editor — hidden file input → AvatarUploader crop modal → upload (mirrors ProfileMenu).
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [pickedFile, setPickedFile] = useState<File | null>(null)
  const [cropOpen, setCropOpen] = useState(false)
  const [avatarSaving, setAvatarSaving] = useState(false)

  const name = draft.trim()
  const dirty = name !== value
  const valid = name.length >= 2 && name.length <= 50

  const save = async () => {
    if (!dirty) return
    if (!valid) { toast.error('Display name must be 2–50 characters'); return }
    setSaving(true); setSaved(false)
    try {
      const updated = await authApi.updateProfile(name)
      const current = useAuthStore.getState().user
      useAuthStore.setState({ user: { ...current, ...updated } as typeof current })
      // Re-mint the access token so its display_name claim is fresh — runtime-api's recordHuman
      // reads the JWT, so chat labels stay stale until the token rotates. Best-effort: the name
      // still converges on the next silent refresh if this single call fails.
      await authApi.refreshToken().catch(() => {})
      // Scope the relabel to the ACTIVE workspace — that's the only one whose
      // transcript is mounted; other workspaces' caches refetch on next visit.
      // The bare `['channel-messages']`/`['channels']` prefixes swept every tenant.
      const wsId = getActiveWorkspaceId() ?? ''
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['member-context', wsId] }),
        // Relabel already-fetched chat history (mine + peers') under the new name.
        qc.invalidateQueries({ queryKey: messagingKeys.channelMessagesInWorkspace(wsId) }),
        qc.invalidateQueries({ queryKey: messagingKeys.channels(wsId) }),
      ])
      setSaved(true)
    } catch (e) {
      toast.error((e as Error).message || 'Could not update display name')
    } finally {
      setSaving(false)
    }
  }

  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null
    e.target.value = '' // reset so picking the same file twice still fires onChange
    if (!f) return
    setPickedFile(f)
    setCropOpen(true)
  }

  const onAvatarSave = async (blob: Blob) => {
    setAvatarSaving(true)
    try {
      const updated = await authApi.uploadAvatar(blob)
      const current = useAuthStore.getState().user
      useAuthStore.setState({ user: { ...current, ...updated } as typeof current })
      setCropOpen(false)
      setPickedFile(null)
    } catch (e) {
      toast.error((e as Error).message || 'Could not update photo')
    } finally {
      setAvatarSaving(false)
    }
  }

  return (
    <div className="rounded-lg border p-5 space-y-5">
      <div>
        <span className="text-sm font-semibold block">Profile</span>
        <p className="text-code-xs text-muted-foreground mt-0.5">
          How you appear to teammates in chat and direct messages.
        </p>
      </div>

      {/* Photo — avatar (also clickable) + an explicit button and the accepted formats. */}
      <div className="flex items-center gap-4">
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={avatarSaving}
          title="Change photo"
          className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Avatar id={operatorId} label={value} size="md" imageUrl={avatarUrl} />
        </button>
        <div className="space-y-1">
          <Button type="button" variant="outline" size="sm" onClick={() => fileInputRef.current?.click()} disabled={avatarSaving}>
            <Icon icon={Camera} size="xs" className="mr-1.5" />
            {avatarSaving ? 'Uploading…' : 'Change photo'}
          </Button>
          <p className="text-code-xs text-muted-foreground">JPEG, PNG, WebP, or HEIC — cropped to 256×256.</p>
        </div>
        {/* eslint-disable-next-line no-restricted-syntax -- hidden file picker; the @nomik/ui rule documents type="file" as the supported exception */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
          className="hidden"
          onChange={onPickFile}
        />
      </div>

      {/* Display name — its own labelled field. */}
      <div className="max-w-sm">
        <label htmlFor="display-name" className="text-sm font-medium block mb-1.5">Display name</label>
        <div className="flex items-center gap-2">
          <Input
            id="display-name"
            value={draft}
            onChange={(e) => { setDraft(e.target.value); setSaved(false) }}
            onKeyDown={(e) => { if (e.key === 'Enter') void save() }}
            className="h-9 text-sm flex-1"
            disabled={saving}
            placeholder="display name"
            maxLength={50}
          />
          <Button variant="default" size="sm" onClick={() => void save()} disabled={saving || !dirty || !valid}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
        {saved && !dirty && (
          <p className="text-success text-xs mt-1.5 inline-flex items-center gap-1"><Icon icon={Check} size="xs" />Saved</p>
        )}
      </div>

      <AvatarUploader
        open={cropOpen}
        onClose={() => { setCropOpen(false); setPickedFile(null) }}
        file={pickedFile}
        onSave={onAvatarSave}
        saving={avatarSaving}
      />
    </div>
  )
}

// "Your context" — the operator profile as a chat sub-view (virtual channel
// `me`, mounted at /workspaces/<wsId>/c/me). Mirrors AgentDashboard's shape
// so YOUR profile and an AGENT's profile feel like the same surface: h-14
// identity row + tab strip + tabbed body.
//
// Today's content is the two real, fully-wired surfaces:
//   oracle       — the Oracle's durable model of you (read-only)
//   preferences  — D45 autonomy dial + altitude/modality/quiet-hours/focus
//
// Live state, curated knowledge, focus nudges, and starter context belong to
// WS7 Phase 2 (the Oracle inference loop) — they'll land as additional tabs
// when their backends ship.
type Tab = 'oracle' | 'preferences'

const TABS: ReadonlyArray<{ key: Tab; label: string }> = [
  { key: 'oracle', label: "oracle's model" },
  { key: 'preferences', label: 'preferences' },
]

function parseTab(raw: string | null): Tab {
  return raw === 'preferences' ? 'preferences' : 'oracle'
}

export function MemberContextHome() {
  const { data, isLoading, isError, refetch } = useMemberContext()
  const markOnboarded = useMarkOnboarded()
  const [params, setParams] = useSearchParams()
  const tab = parseTab(params.get('tab'))
  const setTab = (next: Tab) => {
    const p = new URLSearchParams(params)
    if (next === 'oracle') p.delete('tab')
    else p.set('tab', next)
    setParams(p, { replace: true })
  }

  if (isLoading) {
    return (
      <div className="flex-1 flex items-center justify-center text-muted-foreground">
        <Spinner size="md" />
      </div>
    )
  }
  if (isError || !data) {
    // next-UX P1 (frame 19) — name the cause, offer the fix; never a bare "something went wrong".
    return (
      <div className="flex-1 p-4">
        <StateBanner
          tone="error"
          title="Couldn’t load your member context"
          body="The workspace API didn’t answer. Your data is intact — this view just couldn’t fetch it."
          action={{ label: 'Retry', onClick: () => void refetch() }}
          className="max-w-xl"
        />
      </div>
    )
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="h-14 px-4 border-b flex items-center gap-3 bg-muted/10 shrink-0">
        <div className="h-9 w-9 rounded-full bg-primary/15 text-primary flex items-center justify-center font-semibold text-sm shrink-0">
          {data.profile.displayName.slice(0, 1).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-semibold truncate">{data.profile.displayName}</span>
            <Tag tone="brand" className="shrink-0 uppercase tracking-wide capitalize">
              {data.profile.role}
            </Tag>
            {data.profile.squadName && (
              <span className="inline-flex items-center gap-1 text-code-xs text-muted-foreground truncate">
                <Icon icon={Users} size="xs" /> {data.profile.squadName}
              </span>
            )}
          </div>
          <div className="text-code-xs text-muted-foreground truncate">operator</div>
        </div>
        {/* shrink-0 + whitespace-nowrap keeps the tab strip on one line; without them the pill text
            wrapped and the whole header stacked at narrow widths. */}
        <div className="ml-auto flex shrink-0 items-center rounded-md border bg-background p-0.5 text-xs">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={cn(
                'px-3 py-1 rounded capitalize whitespace-nowrap',
                tab === t.key ? 'bg-accent text-accent-foreground font-medium' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'oracle' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* gaps/12 A1 (frame 24d) — the D46 starter card on first land; "Got it" stamps the
              once-only guard and it never returns (onboarded_at backstop, idempotent). */}
          {data.onboardedAt === null && (
            <StarterContextCard
              displayName={data.profile.displayName}
              memberId={data.profile.memberId}
              onDismiss={() => markOnboarded.mutate()}
              dismissing={markOnboarded.isPending}
            />
          )}
          <OracleModelOfYou model={data.oracle} />
        </div>
      )}

      {tab === 'preferences' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <ProfileSettings value={data.profile.displayName} />
          <AutonomyDial prefs={data.preferences} />
        </div>
      )}
    </div>
  )
}
