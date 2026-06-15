export function DateDivider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 px-4 my-2">
      <div className="flex-1 h-px bg-border" />
      <span className="text-code-xs font-medium text-muted-foreground bg-background px-2 py-0.5 rounded-full border">{label}</span>
      <div className="flex-1 h-px bg-border" />
    </div>
  )
}
