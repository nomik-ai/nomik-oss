import { Avatar } from '@nomik/ui/patterns'
import { isOracle } from '@/shared/lib/identity'

/**
 * MessageAvatar — app-specific wrapper around the @nomik/ui Avatar primitive
 * that decides which tone to pass for a given message. The Avatar primitive
 * does the spec §5 heavy lifting (32px size, color-mix recipes, ring, dot,
 * NomikMark for the oracle tone); the chief-of-staff detection (isOracle) lives
 * in @/shared/lib/identity so the sidebar/roster avatars can share it.
 */

interface MessageAvatarProps {
  label: string
  fromOperator: boolean
  className?: string
}

export function MessageAvatar({ label, fromOperator, className }: MessageAvatarProps) {
  const tone = fromOperator ? 'operator' : isOracle(label) ? 'oracle' : 'agent'
  return <Avatar name={label} size="chat" tone={tone} className={className} />
}
