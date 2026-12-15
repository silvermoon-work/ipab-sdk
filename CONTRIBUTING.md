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

The repository now owns five deliverables, including Layer 0 `@ipab/app-sdk`.
Core `silvermoon-work/ipab` continues to consume the already-published
`@ipab/app-sdk@0.1.0-rc.1`. Its source, ABI, and version are unchanged by this
migration; there is no release authorization and the existing version must not
be republished. Passing local checks does not prove that the published version
originated in `silvermoon-work/ipab-sdk`.

After the migration merges, and before the first separately authorized **new**
version release, an npm administrator must change the `@ipab/app-sdk` Trusted
Publisher in the npm backend from `silvermoon-work/ipab` to
`silvermoon-work/ipab-sdk`, with workflow `publish-npm.yaml` and environment
`npm`. Repository configuration alone does not make this backend change.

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
