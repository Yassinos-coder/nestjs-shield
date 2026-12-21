# nestjs-shield

Public npm package (`nestjs-shield`) that protects a NestJS API in one module: rate limiting, automatic bans, IP lists, bot and scanner blocking, and an admin dashboard, with memory or Redis storage. TypeScript, npm (single package, `package-lock.json`).

Usage and options are in [README.md](README.md), contribution rules in [CONTRIBUTING.md](CONTRIBUTING.md), docs in `docs/` and `docs7/`. Read them when the task touches that area; do not copy them here.

## Commands

- `npm test` before any push: it builds and runs the `node --test` suite. Tests must pass on the supported Node range (`engines`: >=18).
- `.npmrc` sets `min-release-age=7` (seven-day cooldown for new dependency versions; CI installs from the lockfile). For a vetted urgent patch add `min-release-age-exclude[]=package`; do not lower the cooldown.

## Releases (important)

- No GitHub Actions (removed 2026-12-21; do not add it back). A push publishes nothing. Release by hand, only when the user asks: `npm test`, then `npm publish --access public`.
- The documentation site in `docs/` is no longer built by a workflow.

## Invariants

- Backwards compatibility: this is a library other projects depend on. Do not change default behaviour, option names or exported symbols without a changelog entry and a semver-appropriate bump.
- Every security-relevant decision (ban, allow, limit) must fail safe, and a storage failure (Redis down) must not crash the host application.
- Every shipped change gets a `CHANGELOG.md` entry (`/changelog` skill).
