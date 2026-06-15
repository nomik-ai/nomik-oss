import { Link, useSearchParams } from 'react-router'
import { Alert, AlertDescription } from '@nomik/ui'
import { AuthShell } from './AuthShell'

// Landing target when a (cloud-edition) SSO flow fails. Kept minimal in core —
// SSO itself is an ee/ add-on; this just surfaces the error and routes home.
export function SsoErrorPage() {
  const [params] = useSearchParams()
  const message = params.get('message') || params.get('error') || 'Single sign-on could not be completed.'
  return (
    <AuthShell title="Sign-in failed" footer={<Link to="/login" className="text-brand-ink hover:underline">Back to sign in</Link>}>
      <Alert variant="destructive"><AlertDescription>{message}</AlertDescription></Alert>
    </AuthShell>
  )
}
