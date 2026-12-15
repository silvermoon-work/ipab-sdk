# Project-specific agent guidance

This file supplements `AGENTS.md` for `silvermoon-work/ipab-sdk`.

## Scope

This repository hosts the four upper-layer IPAB App SDK packages:

- `packages/bundle-preview-ui` (`@ipab/bundle-preview-ui`)
- `packages/mcp-apps-sdk` (`@ipab/mcp-apps-sdk`)
- `packages/open-sdk` (`@ipab/open-sdk`)
- `packages/web-app-sdk` (`@ipab/web-app-sdk`)

Core IPAB packages (`@ipab/app-sdk`, `@ipab/bundle`, etc.) are consumed from npm
via the `catalog:` protocol in `pnpm-workspace.yaml`. Internal dependencies
between packages in this repo (`@ipab/open-sdk` -> `@ipab/mcp-apps-sdk`) use
`workspace:*`.

## Quality & release gates

- Coverage thresholds are configured at 90% for statements, branches, functions,
  and lines in `vitest.config.ts`.
- `pnpm check` runs `format-check`, `build`, `lint-package`, `typecheck`,
  `lint`, and `test-ci`.
- `pnpm check-release` runs `format-check`, `build`, `lint-package`,
  `typecheck`, `lint`, `test-coverage`, and `test-package-smoke`.
- `scripts/package-smoke.mjs` verifies that all 4 deliverable packages pack,
  install, and import cleanly across every declared export subpath (excluding
  `./package.json`).
- Never pass `--registry` to `pnpm` or `npm` locally; respect the configured
  registry.
