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
