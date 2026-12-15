# IPAB SDK (`@silvermoon-work/ipab-sdk`)

Standalone monorepo for five IPAB App SDK deliverables, from the zero-runtime-
dependency Layer 0 ABI to the upper-layer SDKs. Core packages such as
[`@ipab/bundle`](https://github.com/silvermoon-work/ipab) remain npm
dependencies.

## Packages

| Package                                                   | Description                                                                                                      |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`@ipab/app-sdk`](./packages/app-sdk)                     | Layer 0 minimal kernel ABI types and thin runtime entry, with zero runtime dependencies.                         |
| [`@ipab/bundle-preview-ui`](./packages/bundle-preview-ui) | Framework-agnostic Web Component and React wrapper for rendering IPAB Bundle preview snapshots.                  |
| [`@ipab/mcp-apps-sdk`](./packages/mcp-apps-sdk)           | Layer 1 zero-port MCP Apps SDK and pure browser view client for IPAB applications.                               |
| [`@ipab/open-sdk`](./packages/open-sdk)                   | Layer 2 IPAB Open document domain framework (Viewer & Editor) built on `@ipab/app-sdk` and `@ipab/mcp-apps-sdk`. |
| [`@ipab/web-app-sdk`](./packages/web-app-sdk)             | Local browser bridge for trusted Node IPAB applications.                                                         |

## Dependency boundary and migration

The package graph is acyclic: `@ipab/mcp-apps-sdk` and `@ipab/web-app-sdk`
depend on Layer 0 `@ipab/app-sdk`; `@ipab/open-sdk` depends on Layer 0 and
`@ipab/mcp-apps-sdk`; `@ipab/bundle-preview-ui` is independent of those SDKs.
Dependencies within this repository use `workspace:*`. Core
`silvermoon-work/ipab` consumes the already-published `@ipab/app-sdk@0.1.0-rc.1`
from npm. SDK development or tests consuming the core CLI and bundle tools from
the registry do not create a package cycle: Layer 0 has no runtime dependencies.
Cross-repository relative, `file:`, or `link:` dependencies are not used.

This migration preserves the Layer 0 source, ABI, and existing published version
`0.1.0-rc.1`; it does not authorize a release or republishing that version.
Local validation does not establish that the existing version was published from
this repository. See [Contributing](./CONTRIBUTING.md#releasing) for the
required Trusted Publisher handoff before any separately authorized new-version
release.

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

See [CONTRIBUTING.md](./CONTRIBUTING.md) and
[docs/agent-project.md](./docs/agent-project.md) for maintenance, testing, and
release conventions.

## License

[MIT](./LICENSE)
