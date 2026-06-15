# agents-api

Agent **metadata** CRUD + status lifecycle for the control plane (the live agent *runtime*
is the core app — runtime-api / workspace-web).

- **Port:** 3102 · **DB:** `agentworkspace_agent` · **TypeScript strict**
- **Routes** (`/api/agents`, JWT): `GET`, `POST`, `GET/PUT/DELETE /:id`, `POST /:id/start`, `POST /:id/stop`
- **Run:** `pnpm migrate && pnpm dev`

Full architecture, endpoints, and run steps: [`../../CONTROL-PLANE.md`](../../CONTROL-PLANE.md).
