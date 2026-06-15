# Self-hosting security

An honest threat model for the Community edition, and how to harden a deployment.

## Tenant isolation — what the Community edition gives you

- **Database:** every service connects as a least-privilege Postgres role
  (`agentworkspace_app`, `NOSUPERUSER NOBYPASSRLS`) and row-level security (FORCE RLS) is the
  live tenant fence. Run migrations as the owner role, but **never** run the serving processes as
  a superuser — RLS is inert under a bypassing role.
- **Vault:** per-workspace credentials are encrypted at rest (AES-256-GCM, workspace id as AAD).
  Set a strong `PLATFORM_VAULT_KEY` (32-byte base64) and keep it out of version control.
- **NATS:** workspaces are isolated by **subject** (`t.<workspace>.*`) on a single shared
  connection.

## What is Cloud-only (and why)

> **Per-tenant NATS account federation is a Cloud feature, not in the Community edition.**

Nomik Cloud gives every workspace its *own* NATS account (account-signed credentials, enforced at
the broker connection level). The Community edition uses one shared connection with subject-level
isolation. For a **single-operator** self-host that is the right trade-off; if you run an untrusted
multi-tenant deployment and need account-level NATS isolation, that is a Cloud capability.

## Hardening checklist

- [ ] Serve behind TLS (a reverse proxy); the bundled ports bind to `127.0.0.1` only.
- [ ] Set strong, unique `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, and `PLATFORM_VAULT_KEY`.
- [ ] Keep the serving DB role non-superuser; run migrations separately as the owner.
- [ ] Restrict who can reach the Docker socket the runtime uses to spawn sandboxes.
- [ ] Rotate JWT signing keys periodically (`scripts/setup/gen-jwt-keys.sh`).
- [ ] Keep `.env` files out of git (they are gitignored by default).
