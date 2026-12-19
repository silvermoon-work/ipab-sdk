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

Core IPAB `0.1.0` packages (`@ipab/app-protocol`, `@ipab/bundle`,
`@ipab/bundle-builder`, `@ipab/cli`, `@ipab/ipfs-store`) are published on npm
and consumed via the `catalog:` protocol in `pnpm-workspace.yaml`. Internal SDK
dependencies use `workspace:*`: MCP Apps and Web App depend on Layer 0; Open and
Viewer depend on Layer 0 and MCP Apps (Viewer does not depend on Open). Layer 0
uses `@ipab/app-protocol` for legacy exports and `@ipab/kernel-client` only for
the draft `/kernel` export (both `0.1.0` via `catalog:`). `@ipab/kernel` is
test-only. The graph is acyclic and the protocol has zero runtime dependencies.
Development consumption of registry CLI/bundle tools is not a package cycle. Do
not introduce cross-repository relative, `file:`, or `link:` dependencies.

Preserve canonical protocol reexports, ABI, and wire/error behavior in
`@ipab/app-sdk`; never copy or duplicate `IpabAbiError`. Context access, global
declarations, extension helpers, and bounded stream reading remain in the SDK.
Follow the npm Trusted Publisher and separately authorized exact-version release
gates in `CONTRIBUTING.md`.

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
