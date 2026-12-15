# Project-specific agent guidance

This file supplements `AGENTS.md` for `silvermoon-work/ipab-sdk`.

## Scope

This repository hosts five IPAB App SDK deliverables, including Layer 0:

- `packages/app-sdk` (`@ipab/app-sdk`)
- `packages/bundle-preview-ui` (`@ipab/bundle-preview-ui`)
- `packages/mcp-apps-sdk` (`@ipab/mcp-apps-sdk`)
- `packages/open-sdk` (`@ipab/open-sdk`)
- `packages/web-app-sdk` (`@ipab/web-app-sdk`)

Core IPAB packages (`@ipab/bundle`, bundle tools, CLI, etc.) are consumed from
npm via the `catalog:` protocol in `pnpm-workspace.yaml`. Internal SDK
dependencies use `workspace:*`: MCP Apps and Web App depend on Layer 0; Open
depends on Layer 0 and MCP Apps. Layer 0 has zero runtime dependencies, and the
graph is acyclic. Development consumption of registry CLI/bundle tools is not a
package cycle. Do not introduce cross-repository relative, `file:`, or `link:`
dependencies.

Core consumes the already-published `@ipab/app-sdk@0.1.0-rc.1`. Preserve its
source, tests, ABI, and version during this migration. This work authorizes no
release; do not republish the existing version or describe local validation as
proof of publication from this repository. Follow the post-merge npm Trusted
Publisher handoff and separately authorized new-version checks in
`CONTRIBUTING.md`.

## Quality & release gates

- Coverage thresholds are configured at 90% for statements, branches, functions,
  and lines in `vitest.config.ts`.
- `pnpm check` runs `format-check`, `build`, `lint-package`, `typecheck`,
  `lint`, and `test-ci`.
- `pnpm check-release` runs `format-check`, `build`, `lint-package`,
  `typecheck`, `lint`, `test-coverage`, and `test-package-smoke`.
- `scripts/package-smoke.mjs` verifies the exact five deliverable package names,
  enforces Layer 0's zero-runtime-dependency boundary, and checks that they
  pack, install, and import cleanly across every declared export subpath
  (excluding `./package.json`).
- Never pass `--registry` to `pnpm` or `npm` locally; respect the configured
  registry.
