# Project-specific agent guidance

This file supplements `AGENTS.md` for `silvermoon-work/ipab-sdk`.

## Scope

This repository hosts six IPAB App SDK deliverables, including Layer 0:

- `packages/app-sdk` (`@ipab/app-sdk`)
- `packages/bundle-preview-ui` (`@ipab/bundle-preview-ui`)
- `packages/mcp-apps-sdk` (`@ipab/mcp-apps-sdk`)
- `packages/open-sdk` (`@ipab/open-sdk`)
- `packages/viewer-sdk` (`@ipab/viewer-sdk`)
- `packages/web-app-sdk` (`@ipab/web-app-sdk`)

Core IPAB packages (`@ipab/app-protocol`, `@ipab/kernel-client`, `@ipab/kernel`,
`@ipab/bundle`, `@ipab/bundle-builder`, `@ipab/cli`, `@ipab/ipfs-store`) are
published on npm and consumed via the `catalog:` protocol in
`pnpm-workspace.yaml`. Layer 0 `@ipab/app-sdk` (`0.2.0-rc.0`, Kernel ABI 1.0.0)
has two runtime dependencies via `catalog:`: `@ipab/app-protocol` (`0.3.0-rc.0`)
and `@ipab/kernel-client` (`0.3.0`), and the graph is acyclic. Upper-layer SDKs
(`@ipab/mcp-apps-sdk`, `@ipab/open-sdk`, `@ipab/viewer-sdk`,
`@ipab/web-app-sdk`) depend on `@ipab/app-sdk` (`0.2.0-rc.0`, Kernel ABI 1.0.0)
via `workspace:*`; Open and Viewer depend on MCP Apps via `workspace:*` (Viewer
does not depend on Open). Development consumption of registry kernel/CLI/bundle
tools is not a package cycle. Do not introduce cross-repository relative,
`file:`, or `link:` dependencies.

Preserve canonical protocol and kernel-client re-exports, ABI, and wire/error
behavior in `@ipab/app-sdk`; never copy or duplicate `AppProtocolError`,
`KernelClient`, `KernelApiError`, or `KernelProtocolError`. Follow the npm
Trusted Publisher and separately authorized exact-version release gates in
`CONTRIBUTING.md`.

## Quality & release gates

- Coverage thresholds are configured at 90% for statements, branches, functions,
  and lines in `vitest.config.ts`.
- `pnpm check` runs `format-check`, `build`, `lint-package`, `typecheck`,
  `lint`, and `test-ci`.
- `pnpm check-release` runs `format-check`, `build`, `lint-package`,
  `typecheck`, `lint`, `test-coverage`, and `test-package-smoke`.
- `scripts/package-smoke.mjs` verifies the exact six deliverable package names,
  enforces Layer 0's canonical protocol dependency and singleton error identity
  across installed entry points, and checks that they pack, install, and import
  cleanly across every declared export subpath (excluding `./package.json`).
- Never pass `--registry` to `pnpm` or `npm` locally; respect the configured
  registry.
