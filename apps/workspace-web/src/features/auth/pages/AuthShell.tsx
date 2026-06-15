import { type ReactNode } from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@nomik/ui'

// Centered card chrome shared by every unauthenticated page (login, register,
// verify, reset). Native auth lives IN workspace-web now — no bounce to console.
export function AuthShell({
  title,
  description,
  children,
  footer,
}: {
  title: string
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
}) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background px-4 py-10">
      <div className="mb-6 select-none text-2xl font-display font-extrabold tracking-tight">Nomik</div>
      <main className="w-full max-w-sm">
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="text-xl">{title}</CardTitle>
            {description && <CardDescription>{description}</CardDescription>}
          </CardHeader>
          <CardContent>{children}</CardContent>
        </Card>
      </main>
      {footer && <div className="mt-5 text-sm text-muted-foreground">{footer}</div>}
    </div>
  )
}
