# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities **privately** — do not open a public issue.

- Use GitHub's **private vulnerability reporting** (the "Report a vulnerability" button under the
  repository's **Security** tab), or
- email **security@nomik.dev** *(self-hosters: replace with your own contact before publishing)*.

Please include a description, reproduction steps, and impact. We aim to acknowledge within
**48 hours** and to keep you updated as we triage and fix.

## Supported versions

Security fixes target the latest release on `main`.

## Self-hosting hardening

See [SELF-HOSTING-SECURITY.md](./SELF-HOSTING-SECURITY.md) for the threat model and the
hardening checklist (database least-privilege, vault key, NATS isolation).
