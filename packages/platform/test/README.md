# `@nomik/platform` test suite

The CI-gated proof of the WS-ISO acceptance criteria (`docs/specs/WS-ISO-identity-tenancy-isolation.md` §Acceptance). One test per layer or per bullet, gated on every push to `main` via `.github/workflows/ci.yml` (`db-isolation` job).

| Test | Script | Owns | Spec bullet |
|---|---|---|---|
| `rls-negative-test.mjs` | `test:isolation` | Cross-tenant denial at the DB. Dynamic FORCE discovery + manifest cross-check; per-table 4-op proofs (SELECT/INSERT/UPDATE/DELETE); both `workspaces SELECT` branches (`id = current_workspace` + `OR member of via current_principal`). | #1 (DB) |
| `authz-negative-test.mjs` | `test:authz` | Cross-tenant denial at the API. `requireRole` (cross-tenant + role floor); all 6 branches of `can(principal, primitive, ctx)`; explicit human↔agent **parity** assertions (D8); **last-owner floor** lifecycle (`listWorkspaceOwners`). | #1 (API), #2, #3 |
| `nats-isolation-test.mjs` | `test:nats-isolation` | Cross-tenant denial at the broker. **P0 perimeter** today: parses `docker-compose.yml`, asserts every nats port is loopback-bound + the `command:` enables `--auth <token>`. PR4 **account boundary** is scaffolded — fails loudly via `runRealAssertions` when any `NATS_ACCOUNT_RESOLVER`/`JWT`/`CREDS`/`OPERATOR_JWT` env signal is set without the contract implemented (prints the 5-bullet contract). | #1 (NATS) |
| `operator-id-purge-test.mjs` | `test:operator-id-purge` | `git grep OPERATOR_ID` over `services/`, `agent-runtime/`, `apps/`, `packages/` (docs + this file excluded). Fails if anyone reintroduces the WS1-removed legacy identity. | #6 |
| `vault-crypto-test.mjs` | `test:vault-crypto` | PR5 vault crypto contract: ciphertext ≠ plaintext, IV randomized (two encryptions differ), same-AAD round-trip recovers plaintext, **cross-tenant AAD throws** (closed on tag mismatch — the defense-in-depth that makes a row-copy attack fail). | #4 (partial) |
| `http-cross-tenant-test.mjs` | `test:http-cross-tenant` | End-to-end HTTP gate. Mints JWTs locally with the same RSA key agents-api was booted with, seeds users/principals/workspace/memberships via pg, hits live agents-api. Proves routes actually **mount** the gate (a new route forgetting `requireRole` would slip past the middleware-only test). | #1 (route-mount) |
| `member-context-test.mjs` | `test:member-context` | D45 schema acceptance: per-workspace `context_prefs` on `workspace_members`, optional personal `context_default` on global principal, agent-CHECK, write-time seed, validator. *(Owned by the D45 session.)* | #7 |

## Adding a new tenant table

`rls-negative-test.mjs` **discovers** FORCEd tables dynamically. To add coverage for a new table:

1. Land the migration that creates the table + `ALTER TABLE ... FORCE ROW LEVEL SECURITY` + per-command policies.
2. Update the `EXPECTED_FORCED` manifest at the top of `rls-negative-test.mjs` to include `<schema>.<table>`.
3. (Optional) Add explicit 4-op cross-tenant assertions for the new table in the `rls_tester` block.

Step 2 is enforced — the manifest cross-check fails CI on drift either way (missing or unexpected).

## When PR4 ships

Replace the `runRealAssertions()` stub in `nats-isolation-test.mjs` with the five contract assertions enumerated in the BLOCKED report (anonymous-reject, cross-account publish/subscribe denied, identity-derived `from`, per-account JetStream/KV). The detection is already wired — any `NATS_*` env signal in CI/staging/prod will route through your new impl.

## Running locally

```bash
docker compose up -d postgres                          # the consolidated PG (port 15432)
./scripts/migrate-all.sh                                # every service's migrations
pnpm --filter @nomik/platform run test:isolation        # DB layer (37 assertions)
pnpm --filter @nomik/platform run test:authz            # API + can() + last-owner (19)
pnpm --filter @nomik/platform run test:nats-isolation   # P0 perimeter + PR4 contract
pnpm --filter @nomik/platform run test:operator-id-purge
pnpm --filter @nomik/platform run test:vault-crypto
# test:http-cross-tenant needs agents-api booted with a known JWT keypair — see ci.yml
```

CI is the truth — local `pnpm exec tsc` is unfaithful (resolves stray `~/node_modules` outside the repo). The platform suite runs cleanly on the CI runner against a fresh Postgres.
