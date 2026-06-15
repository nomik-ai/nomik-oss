// The centered placeholder shown in place of file content — loading errors, binary/oversized files,
// empty selection. Shared by FileView and the workspace explorer.
import type { ComponentType, ReactNode } from 'react'

interface Props {
  icon: ComponentType<{ className?: string }>
  title: string
  detail?: string
  // Optional action (e.g. a Download link) for files that can't render inline.
  action?: ReactNode
}

export function FileNotice({ icon: Icon, title, detail, action }: Props) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
      <Icon className="h-6 w-6" />
      <p className="text-sm font-medium text-foreground">{title}</p>
      {detail && <p className="text-xs">{detail}</p>}
      {action}
    </div>
  )
}
