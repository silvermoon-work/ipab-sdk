# IPAB SDK (`@silvermoon-work/ipab-sdk`)

Standalone monorepo for five IPAB App SDK deliverables, from the Layer 0 app
runtime to the upper-layer SDKs. Core packages such as
[`@ipab/bundle`](https://github.com/silvermoon-work/ipab) remain npm
dependencies.

## Packages

| Package                                                   | Description                                                                                                      |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`@ipab/app-sdk`](./packages/app-sdk)                     | Layer 0 thin app runtime and compatible reexports of the canonical app protocol.                                 |
| [`@ipab/bundle-preview-ui`](./packages/bundle-preview-ui) | Framework-agnostic Web Component and React wrapper for rendering IPAB Bundle preview snapshots.                  |
| [`@ipab/mcp-apps-sdk`](./packages/mcp-apps-sdk)           | Layer 1 zero-port MCP Apps SDK and pure browser view client for IPAB applications.                               |
| [`@ipab/open-sdk`](./packages/open-sdk)                   | Layer 2 IPAB Open document domain framework (Viewer & Editor) built on `@ipab/app-sdk` and `@ipab/mcp-apps-sdk`. |
| [`@ipab/web-app-sdk`](./packages/web-app-sdk)             | Local browser bridge for trusted Node IPAB applications.                                                         |

## Dependency boundary and migration

The package graph is acyclic: `@ipab/mcp-apps-sdk` and `@ipab/web-app-sdk`
depend on Layer 0 `@ipab/app-sdk`; `@ipab/open-sdk` depends on Layer 0 and
`@ipab/mcp-apps-sdk`; `@ipab/bundle-preview-ui` is independent of those SDKs.
Dependencies within this repository use `workspace:*`. Layer 0 depends only on
the exact registry version `@ipab/app-protocol@0.1.0-rc.0`, owned by core
`silvermoon-work/ipab`. That protocol has no runtime dependencies and does not
depend on the SDK. SDK development or tests consuming the core CLI and bundle
tools from the registry do not create a package cycle. Cross-repository
relative, `file:`, or `link:` dependencies are not used.

The `@ipab/app-sdk@0.1.0-rc.2` candidate preserves existing public exports, ABI
and wire/error behavior while moving protocol ownership to core. All four entry
points (both packages' root and `/protocol`) share one `IpabAbiError`
constructor. The dependency/ownership change warrants a new candidate, not
republishing `0.1.0-rc.1`. No release is authorized. See
[Contributing](./CONTRIBUTING.md#releasing) for the required release order and
registry dependency blocker.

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
