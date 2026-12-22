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

### Release order and Trusted Publishing gates

The repository owns six deliverables, including Layer 0 `@ipab/app-sdk`, which
re-exports the canonical Kernel ABI 1.0.0 protocol from core's published
`@ipab/app-protocol` (`0.3.0-rc.0`, consumed via `catalog:`) and
`@ipab/kernel-client` (`0.3.0`, consumed via `catalog:`).

Before publishing any package, verify that its npm Trusted Publisher in the npm
backend points to `silvermoon-work/ipab-sdk`, with workflow `publish-npm.yaml`
and environment `npm` (the `@ipab/app-protocol` publisher belongs to
`silvermoon-work/ipab`, workflow `publish-npm.yaml`, environment `npm`).
Repository configuration alone does not make this backend change. Release order
is core protocol (`silvermoon-work/ipab`), then `@ipab/app-sdk`, then upper SDKs
as needed. Each step requires separate exact-version/SHA authorization and
available registry dependencies.

For any release, authorize an exact new version and exact main SHA. Verify main
ancestry, unique package/tag mapping, registry version absence, and internal
runtime/peer dependency availability through the existing publish gate. Require
successful exact-SHA main-push `ci.yaml` evidence for the default and every
compatibility matrix job plus `CI verification (v2)`, and exact-SHA
`release-validation.yaml` evidence for every full matrix job plus
`Release verification (v2)`. Local checks are not a substitute for this
evidence. Publish only the selected mapped package, never recursively; stable
`x.y.z` versions use `latest`, while prereleases use continuous `x.y.z-rc.n`
versions starting at `rc.0` and the `rc` channel. Do not publish, create/move
release tags, or change dist-tags without separate explicit authorization.
