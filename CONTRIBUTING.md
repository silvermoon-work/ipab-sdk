# Contributing to `ipab-sdk`

This repository follows the same workspace, quality, and npm Trusted Publishing
conventions as core `silvermoon-work/ipab`.

## Setup

Use the Node.js version in `.node-version` and the `pnpm` version in
`package.json`:

```bash
pnpm install
```

## Verification

Run the root check before submitting changes:

```bash
pnpm check
```

Additional validation commands:

- `pnpm build` — build all packages via Turborepo
- `pnpm typecheck` — strict TypeScript check across root and packages
- `pnpm lint` — type-aware ESLint with `--max-warnings=0`
- `pnpm format-check` — Prettier formatting check
- `pnpm lint-package` — `publint --strict` for all deliverable packages
- `pnpm test` — run all Vitest suites
- `pnpm test-coverage` — run Vitest with 90% global coverage thresholds
- `pnpm test-package-smoke` — install packed tarballs and verify all exported
  entry points
- `pnpm check-release` — full release validation sequence

## Releasing

Packages are published individually to npm via
`.github/workflows/publish-npm.yaml` using npm Trusted Publishing
(`id-token: write`) and `@silvermoon-work/devtool.publish-gate`, gated on
exact-SHA `ci.yaml` and `release-validation.yaml` runs. Manual
`workflow_dispatch` is dry-run only.

### Layer 0 migration handoff

The repository owns five deliverables, including Layer 0 `@ipab/app-sdk`. The
`0.1.0-rc.2` app SDK candidate reexports the canonical protocol from core's
`@ipab/app-protocol@0.1.0-rc.0`, preserving old public exports and ABI/error
behavior. Protocol ownership and this exact runtime dependency warrant the new
candidate. There is no release authorization; never republish `0.1.0-rc.1`.

The protocol candidate `0.1.0-rc.0` is currently unpublished, not the package
name itself: registry now lists bootstrap placeholders `0.0.0-stage`
(2026-12-15T15:49:00.764Z) and `0.0.0` (2026-12-15T15:52:08.207Z), with `latest`
pointing to `0.0.0`. The initial package 404 is historical. Placeholders are not
the required protocol implementation and do not establish Publisher
configuration or release authorization; never overwrite or silently use them.
Normal frozen install and CI are blocked until it is published and a normal
`pnpm install` can regenerate the lockfile from registry metadata. The existing
lockfile deliberately has no invented protocol resolution or integrity; keep
this change draft until that blocker is resolved. A copied-tree integration
using the real packed protocol with temporary overrides (including the smoke
consumer) may validate behavior, but is not proof of normal registry/frozen
installation. Never persist local tarball, `file:`, `link:`, or cross-repository
source dependencies.

After the migration merges, and before the first separately authorized **new**
version release, an npm administrator must verify the `@ipab/app-sdk` Trusted
Publisher in the npm backend points to `silvermoon-work/ipab-sdk`, with workflow
`publish-npm.yaml` and environment `npm`. Repository configuration alone does
not make this backend change. The protocol publisher belongs to
`silvermoon-work/ipab`, workflow `publish-npm.yaml`, environment `npm`; the app
SDK publisher remains `silvermoon-work/ipab-sdk`. Release order is protocol,
then the new app SDK, then upper SDKs/CLI as needed. Each step needs separate
exact-version/SHA authorization and available registry dependencies.

For that future release, authorize an exact new version and exact main SHA.
Verify main ancestry, unique package/tag mapping, registry version absence and
internal runtime/peer dependency availability through the existing publish gate.
Require successful exact-SHA main-push `ci.yaml` evidence for the default and
every compatibility matrix job plus `CI verification (v2)`, and exact-SHA
`release-validation.yaml` evidence for every full matrix job plus
`Release verification (v2)`. Local checks are not a substitute for this
evidence. Publish only the selected mapped package, never recursively; stable
versions use `latest`, while prereleases use continuous `x.y.z-rc.n` versions
starting at `rc.0` and the `rc` channel. Do not publish, create/move release
tags, or change dist-tags without separate explicit authorization.
