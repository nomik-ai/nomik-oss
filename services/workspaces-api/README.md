# workspaces-api

Workspaces **and** Teams (members/roles/invites) for the control plane — metadata in Postgres.

- **Port:** 3103 · **DB:** `agentworkspace_auth` (`workspace` + `team` schemas) · **TypeScript strict**
- **Routes** (JWT): `/v1/workspaces` (CRUD) · `/v1/teams` (CRUD + `/:id/members` + `/:id/members/:memberId`)
- **Run:** `pnpm migrate && pnpm dev`

Full architecture, endpoints, and run steps: [`../../CONTROL-PLANE.md`](../../CONTROL-PLANE.md).
