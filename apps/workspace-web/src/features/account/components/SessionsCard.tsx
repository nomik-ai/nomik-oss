import { useState } from 'react'
import { useNavigate } from 'react-router'
import { LogOut } from 'lucide-react'
import { Icon, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Spinner } from '@nomik/ui'
import { useAuth } from '@/features/auth/hooks/useAuth'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { authApi } from '@/features/auth/api/authApi'

// Sign-out controls: this-device + every-active-session. The latter calls
// authApi.logoutAll() which fans out a revocation per the WS11 §2.2 denylist,
// then clears local session state and bounces to login.
export function SessionsCard() {
  const { logout } = useAuth()
  const navigate = useNavigate()
  const clearSession = useAuthStore((s) => s.clearSession)
  const [signingOutAll, setSigningOutAll] = useState(false)

  const signOutEverywhere = async () => {
    setSigningOutAll(true)
    try {
      await authApi.logoutAll()
    } catch (err) {
      console.warn('logout-all failed; cleared local anyway', err)
    } finally {
      clearSession()
      navigate('/auth/login', { replace: true })
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Sessions</CardTitle>
        <CardDescription>
          Sign out of this device, or force-sign-out of every active session
          (every browser, every device).
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-3">
        <Button variant="destructive" onClick={() => logout()}>
          <Icon icon={LogOut} size="sm" className="mr-2" />
          Sign out
        </Button>
        <Button variant="outline" onClick={signOutEverywhere} disabled={signingOutAll}>
          {signingOutAll
            ? <Spinner size="sm" className="mr-2" />
            : <Icon icon={LogOut} size="sm" className="mr-2" />}
          Sign out everywhere
        </Button>
      </CardContent>
    </Card>
  )
}
