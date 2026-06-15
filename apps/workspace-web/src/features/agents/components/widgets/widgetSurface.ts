import { resolveWidgetSurface, SURFACE_DEFAULTS } from '@nomik/widgets/catalog'
import type { BlockKitDoc } from '@nomik/widgets/types'

// True when a widget reads better in the docked WidgetPane than crammed inline.
// The engine's resolver (resolveWidgetSurface, catalog.ts) is keyed by a single
// representative block "kind" + precedence (doc.display > kind default > inline);
// for a whole doc we pick its first panel-defaulting block (chart/graph/embed/
// card.workflow_run), else its first block, then defer to the pure resolver.
// App-side so @nomik/widgets stays UI-agnostic.
export function widgetWantsPanel(doc: BlockKitDoc): boolean {
  const kind = doc.blocks.find((b) => b.type in SURFACE_DEFAULTS)?.type ?? doc.blocks[0]?.type
  return resolveWidgetSurface(doc, kind) === 'panel'
}
