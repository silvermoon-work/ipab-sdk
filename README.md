# IPAB SDK (`@silvermoon-work/ipab-sdk`)

Standalone monorepo for five IPAB App SDK deliverables, from the Layer 0 app
runtime to the upper-layer SDKs. Core packages such as
[`@ipab/bundle`](https://github.com/silvermoon-work/ipab) remain npm
dependencies.

## Packages

| Package                                                   | Description                                                                                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| [`@ipab/app-sdk`](./packages/app-sdk)                     | Layer 0 thin app runtime and compatible reexports of the canonical app protocol.                                             |
| [`@ipab/bundle-preview-ui`](./packages/bundle-preview-ui) | Framework-agnostic Web Component and React wrapper for rendering IPAB Bundle preview snapshots.                              |
| [`@ipab/mcp-apps-sdk`](./packages/mcp-apps-sdk)           | Layer 1 zero-port MCP Apps SDK and pure browser view client for IPAB applications.                                           |
| [`@ipab/open-sdk`](./packages/open-sdk)                   | Layer 2 IPAB Open document domain framework (Viewer & Editor) built on `@ipab/app-sdk` and `@ipab/mcp-apps-sdk`.             |
| [`@ipab/viewer-sdk`](./packages/viewer-sdk)               | Layer 2 IPAB Viewer SDK for read-only human viewing, structured selection/feedback, and Agent-driven editing with live sync. |
| [`@ipab/web-app-sdk`](./packages/web-app-sdk)             | Local browser bridge for trusted Node IPAB applications.                                                                     |

## Dependency boundary

The package graph is acyclic: `@ipab/app-sdk` (`0.2.0-rc.0`, Kernel ABI 1.0.0)
depends on `@ipab/app-protocol` (`0.3.0-rc.0`) and `@ipab/kernel-client`
(`0.3.0`) via `catalog:` in `pnpm-workspace.yaml`. Upper-layer SDKs
(`@ipab/mcp-apps-sdk`, `@ipab/open-sdk`, `@ipab/viewer-sdk`,
`@ipab/web-app-sdk`) currently pin published `@ipab/app-sdk@0.1.0` until their
respective Kernel ABI 1.0.0 migrations; `@ipab/open-sdk` and `@ipab/viewer-sdk`
depend on `@ipab/mcp-apps-sdk` via `workspace:*`, and `@ipab/bundle-preview-ui`
is independent of those SDKs.

Core IPAB packages (`@ipab/app-protocol`, `@ipab/kernel-client`, `@ipab/kernel`,
`@ipab/bundle`, `@ipab/bundle-builder`, `@ipab/cli`, `@ipab/ipfs-store`) are
published on npm and consumed via `catalog:` in `pnpm-workspace.yaml`.
`@ipab/app-sdk` re-exports the canonical `AppProtocolError` from
`@ipab/app-protocol` and `KernelClient` / error classes from
`@ipab/kernel-client` without duplicating them. SDK development or tests
consuming core kernel/CLI/bundle tools from the registry do not create a package
cycle. Cross-repository relative, `file:`, or `link:` dependencies are not used.

See [Contributing](./CONTRIBUTING.md#releasing) for the release order and
Trusted Publishing release gates.

## Development

Requirements:

- Node.js version specified in `.node-version` (runtime support: `>=22.20.0`)
- `pnpm` version specified in `package.json` (`packageManager`)

Common commands:

```bash
pnpm install
pnpm check
pnpm test-coverage
pnpm test-package-smoke
pnpm check-release
```

See [CONTRIBUTING.md](./CONTRIBUTING.md), [CHANGELOG.md](./CHANGELOG.md),
[SECURITY.md](./SECURITY.md), and
[docs/agent-project.md](./docs/agent-project.md) for maintenance, testing,
security, and release conventions.

## License

[MIT](./LICENSE)
