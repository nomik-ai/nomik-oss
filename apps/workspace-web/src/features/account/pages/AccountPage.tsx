// 🟦 PRESENTATION — Personal scope (/v1/me/*) UI, standalone account shell.
//
// Single landing page for everything personal, rendered at /account WITHOUT a
// surrounding workspace shell (no workspace context). Composes:
//   - Profile (display name, email, role, avatar)
//   - Sessions (sign out, sign out everywhere)
//   - Personal default context (D45 — carried into new workspaces)
//   - GDPR controls (export-personal, erase-personal — D16 floor)
//   - Personal connections (CONNECTOR-PRINCIPAL-BINDING §11.1 — cross-workspace)
//
// Ported from console-web's features/me/pages/MePage.tsx. SignInMethodsCard
// (SSO) is intentionally OMITTED here — it's a cloud/ee feature.

import { UserCog } from 'lucide-react'
import { PageHeader } from '@nomik/ui'
import { ProfileCard } from '../components/ProfileCard'
import { LocaleCard } from '../components/LocaleCard'
import { SessionsCard } from '../components/SessionsCard'
import { PersonalContextCard } from '../components/PersonalContextCard'
import { GdprControlsCard } from '../components/GdprControlsCard'
import { PersonalConnectionsCard } from '../components/PersonalConnectionsCard'

export function AccountPage() {
  return (
    <div className="mx-auto w-full max-w-2xl px-4 py-8">
      <div className="space-y-6">
        <PageHeader
          icon={UserCog}
          title="Your account"
          description="Personal preferences and GDPR controls. Per-workspace settings (the autonomy dial in each workspace) override these defaults."
        />
        <ProfileCard />
        <LocaleCard />
        <SessionsCard />
        <PersonalContextCard />
        <GdprControlsCard />
        <PersonalConnectionsCard />
      </div>
    </div>
  )
}
