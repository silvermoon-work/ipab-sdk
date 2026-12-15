# Project-specific agent guidance

This file supplements `AGENTS.md` for `silvermoon-work/ipab-sdk`.

## Scope

This repository hosts five IPAB App SDK deliverables, including Layer 0:

- `packages/app-sdk` (`@ipab/app-sdk`)
- `packages/bundle-preview-ui` (`@ipab/bundle-preview-ui`)
- `packages/mcp-apps-sdk` (`@ipab/mcp-apps-sdk`)
- `packages/open-sdk` (`@ipab/open-sdk`)
- `packages/web-app-sdk` (`@ipab/web-app-sdk`)

Core IPAB packages (`@ipab/app-protocol`, `@ipab/bundle`, bundle tools, CLI,
etc.) are consumed from npm via the `catalog:` protocol in
`pnpm-workspace.yaml`. Internal SDK dependencies use `workspace:*`: MCP Apps and
Web App depend on Layer 0; Open depends on Layer 0 and MCP Apps. Layer 0 has
exactly one runtime dependency, `@ipab/app-protocol@0.1.0-rc.0`, and the graph
is acyclic. The canonical protocol has zero runtime dependencies. Development
consumption of registry CLI/bundle tools is not a package cycle. Do not
introduce cross-repository relative, `file:`, or `link:` dependencies.

The app SDK candidate is `0.1.0-rc.2` because protocol ownership and the runtime
dependency change. Preserve existing public exports, tests, ABI, and wire/error
behavior through canonical reexports; never copy or duplicate `IpabAbiError`.
Context access, global declarations, legacy adaptation, extension helpers and
bounded stream reading remain in the SDK. This work authorizes no release.
Follow the npm Trusted Publisher handoff and separately authorized exact-version
checks in `CONTRIBUTING.md`.

## Quality & release gates

- Coverage thresholds are configured at 90% for statements, branches, functions,
  and lines in `vitest.config.ts`.
- `pnpm check` runs `format-check`, `build`, `lint-package`, `typecheck`,
  `lint`, and `test-ci`.
- `pnpm check-release` runs `format-check`, `build`, `lint-package`,
  `typecheck`, `lint`, `test-coverage`, and `test-package-smoke`.
- `scripts/package-smoke.mjs` verifies the exact five deliverable package names,
  enforces Layer 0's exact canonical protocol dependency and singleton error
  identity across installed entry points, and checks that they pack, install,
  and import cleanly across every declared export subpath (excluding
  `./package.json`).
- Never pass `--registry` to `pnpm` or `npm` locally; respect the configured
  registry.
- The unavailable protocol candidate `0.1.0-rc.0` blocks normal lockfile
  regeneration and CI. The package name already has bootstrap placeholders
  `0.0.0-stage` and `0.0.0`; those do not satisfy the dependency or prove
  Publisher configuration. Do not overwrite or fall back to them. Preserve the
  existing truthful lockfile until the registry dependency exists; never
  fabricate a resolution/integrity or commit local tarball overrides. Explicitly
  authorized copied-tree tarball integration is not a registry/frozen success.
