# nestjs-shield

Public npm package (`nestjs-shield`) that protects a NestJS API in one module: rate limiting, automatic bans, IP lists, bot and scanner blocking, and an admin dashboard, with memory or Redis storage. TypeScript, npm (single package, `package-lock.json`).

Usage and options are in [README.md](README.md), contribution rules in [CONTRIBUTING.md](CONTRIBUTING.md), docs in `docs/` and `docs7/`. Read them when the task touches that area; do not copy them here.

## Commands

- `npm test` before any push: it builds and runs the `node --test` suite. Tests must pass on the supported Node range (`engines`: >=18).
- `.npmrc` sets `min-release-age=7` (seven-day cooldown for new dependency versions; CI installs from the lockfile). For a vetted urgent patch add `min-release-age-exclude[]=package`; do not lower the cooldown.

## Releases (important)

- `.github/workflows/publish.yml` publishes to npm when `package.json`'s version changes on `main`. A push that bumps the version **publishes immediately**, so bump the version only for a real release and only when the user asks. Publishing uses `--provenance`.
- The workflow still authenticates with the `NPM_TOKEN` secret. To remove that long-lived token, configure a trusted publisher for the package on npmjs.com (repository `Yassinos-coder/nestjs-shield`, workflow `publish.yml`), then delete the `NODE_AUTH_TOKEN` env and the secret. Do this only when the user asks.
- Workflow actions are pinned to commit SHAs; keep them pinned when updating.

## Invariants

- Backwards compatibility: this is a library other projects depend on. Do not change default behaviour, option names or exported symbols without a changelog entry and a semver-appropriate bump.
- Every security-relevant decision (ban, allow, limit) must fail safe, and a storage failure (Redis down) must not crash the host application.
- Every shipped change gets a `CHANGELOG.md` entry (`/changelog` skill).
