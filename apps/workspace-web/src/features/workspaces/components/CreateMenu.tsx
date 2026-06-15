import { useNavigate } from 'react-router'
import { Plus, Target, Bot, Boxes, Hash, Users, Sparkles } from 'lucide-react'
import {
  Icon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@nomik/ui'
import { useWorkspacePath } from '../hooks/useWorkspacePath'

// next-UX SHELL-AND-NAVIGATION.md §2.C — the topbar's single global Create (＋):
// a context-aware quick-launch to where each thing is created. Honest by design —
// every item navigates to the real creation surface (no fake dialogs).
export function CreateMenu() {
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  const go = (p: string) => navigate(ws(p))

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="create"
          aria-label="Create"
          className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium text-signature transition-colors hover:bg-signature-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Icon icon={Plus} className="h-4 w-4 shrink-0" />
          <span className="hidden md:inline">Create</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="min-w-52">
        {/* The guided fast path: start from the curated recipe library (the home
            Recipes moved to when its topbar pill was retired — §2.C). Signature
            tint marks it as the headline create action. */}
        <DropdownMenuItem onSelect={() => go('recipes')} className="cursor-pointer text-signature focus:text-signature">
          <Icon icon={Sparkles} size="sm" className="mr-2" /> Start from a recipe
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => go('goals')} className="cursor-pointer">
          <Icon icon={Target} size="sm" className="mr-2" /> Propose a goal
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => go('manage/agents/create')} className="cursor-pointer">
          <Icon icon={Bot} size="sm" className="mr-2" /> New agent
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => go('records')} className="cursor-pointer">
          <Icon icon={Boxes} size="sm" className="mr-2" /> New record
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => go('c/global')} className="cursor-pointer">
          <Icon icon={Hash} size="sm" className="mr-2" /> New channel
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => go('manage/members')} className="cursor-pointer">
          <Icon icon={Users} size="sm" className="mr-2" /> Invite member
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
