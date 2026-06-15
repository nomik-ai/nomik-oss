# @nomik/ui

Shared UI primitives for AgentWorkspace frontends (`console-web`, `workspace-web`).

## Pattern: source-mode

This package is **not built**. Apps consume `src/*.tsx` directly through pnpm's
workspace symlink; Vite and TypeScript compile on the fly. Saves a build step
in dev, eliminates a "rebuild the package before the app sees changes" footgun.

The contract:

- `package.json` `exports` points at `./src/index.ts` and `./src/utils/cn.ts`
- TypeScript `moduleResolution: "bundler"` in apps resolves the package
- Tailwind v4's `@source` directive in each app's CSS scans this package's
  `src/**/*.{ts,tsx}` so class names land in the build

## Adding a primitive

1. Drop a new file under `src/components/ui/<name>.tsx`. Import `cn` via
   `../../utils/cn`, not via `@nomik/ui` (we're inside the package).
2. Add a line to `src/index.ts` re-exporting the named members. **Explicit
   named exports** — not `export *` — so the public surface is greppable and
   IDEs auto-import correctly.
3. Use it from apps: `import { YourThing } from '@nomik/ui'`.

No build step. No `pnpm install`. Hot-reload picks it up.

## Shared vs per-app — the rule

If both apps use the affordance, it belongs here. If only one app uses it (or
the variants are too different to harmonize), keep it per-app.

Currently shared from `@nomik/ui`: badge, button (with `default` cyan workhorse,
`brand-glow` for marquee primary CTAs, `consequential` for irreversible magenta
actions, `signature`/`signature-ghost` teal for brand-moment celebrations, plus
shadcn-standard `destructive`/`outline`/`secondary`/`ghost`/`link`/`success`/`warning`),
`NomikMark` + `NomikWordmark` (inline-SVG washi-tape N), card, collapsible,
dropdown-menu, field, input (+ `FIELD_CLASS`), label, select, textarea,
plus the `cn` helper.

Currently shared from `@nomik/ui/patterns` — T5 "Full Tape Brand" composite
primitives that encode the 2026 multi-agent UX conventions: `Avatar` (single
rounded-md shape, identity via colour), `RoleCard`, `ActionReceiptCard`,
`ApprovalCard` (magenta consequential moment), `ActionControlCard` (irreversible
inline confirm), `RolePill` (agent/operator 9.5px chip).

Currently per-app:

- **console-web**: alert, alert-dialog, avatar, password-input, radio-group, table.
- **workspace-web**: avatar adapter (persona-coloured monogram for roster surfaces),
  `MessageAvatar` (brand-tinted backplate + NomikMark for Oracle — the chat-row
  recipe per DESIGN_SYSTEM.md §7), checkbox, dialog, form, separator, skeleton, switch.

Promote a per-app primitive only when the other app needs the exact same
shape. Don't pre-emptively share things "for symmetry" — the cost of
re-aligning later is small; the cost of an awkward shared API is large.

## Style contract (Tailwind v4 + T5 tokens · dark-default, light-stub)

Components reference semantic tokens (`bg-card`, `text-muted-foreground`,
`border-border`, `bg-brand`, `text-brand-ink`, `bg-consequential`, `text-positive-ink`,
…) defined in `src/tokens.css` (Tier 1 hex primitives + Tier 2 semantic roles +
the FILL vs INK split — see DESIGN_SYSTEM.md §2). Both apps import
`@nomik/ui/tokens.css` so Tier 1/2 are shared by definition; only app-local
Tier 3 surfaces (sidebar, chart, terminal palette) live in each app's own CSS.

Light mode is opt-in via `<html data-theme="light">`. The `-ink` variants
flip to AA-darkened shades on cream automatically — components never branch.

Dark-only — there is no `.dark` class flip. Tokens are flat under `:root`.

Canonical reference: `docs/design/ATELIER-DESIGN-SYSTEM.md`.

If a primitive needs a new Tier 2 token, add it to `tokens.css` (propagates
to both apps automatically). If it's Tier 3, add to BOTH apps' CSS.

## Deps

- Radix UI primitives (`@radix-ui/react-dropdown-menu`, `react-select`,
  `react-slot`) — owned by the package; bumping happens here.
- `lucide-react`, `class-variance-authority`, `clsx`, `tailwind-merge` —
  declared as dependencies (not peer) so apps don't have to know about them.
- React/ReactDOM — peer deps; apps provide them.
