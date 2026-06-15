# accounts-api

Email/password authentication + JWT for the AgentWorkspace control plane.

- **Port:** 3101 · **DB:** `agentworkspace_auth` (`auth` schema) · **TypeScript strict**
- **Routes** (`/v1/auth`): `register`, `login`, `refresh`, `me`, `validate`, `profile` (PUT), `logout`
- **Run:** `pnpm migrate && pnpm dev`

Full architecture, endpoints, and run steps: [`../../CONTROL-PLANE.md`](../../CONTROL-PLANE.md).
