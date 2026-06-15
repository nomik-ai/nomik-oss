# Contributing to Nomik

Thanks for your interest in improving Nomik.

## Developer Certificate of Origin (DCO)

All commits must be signed off — by signing off you certify the
[Developer Certificate of Origin](https://developercertificate.org/):

```bash
git commit -s -m "your message"
```

## Dev loop

- Node 22 (`.nvmrc`) + pnpm. Install with `pnpm install`.
- TypeScript strict throughout. Run `pnpm -r --if-present run type-check` before opening a PR.
- The platform is a source-mode workspace package (`@nomik/platform`); services run via `tsx`.
- Don't commit secrets. `.env` files are gitignored; only `.env.example` / `.env.template` ship.

## Pull requests

- Keep PRs focused. Describe what changed and why.
- Match the surrounding code's conventions (naming, structure, comment density).
- Add or update tests for behavioural changes.

## Reporting security issues

Do **not** open a public issue for vulnerabilities — see [SECURITY.md](./SECURITY.md).
