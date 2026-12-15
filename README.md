# IPAB SDK (`@silvermoon-work/ipab-sdk`)

Standalone monorepo for the upper-layer IPAB App SDK packages, built on top of
the core [`@ipab/app-sdk`](https://github.com/silvermoon-work/ipab) and
[`@ipab/bundle`](https://github.com/silvermoon-work/ipab) packages.

## Packages

| Package                                                   | Description                                                                                                      |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`@ipab/bundle-preview-ui`](./packages/bundle-preview-ui) | Framework-agnostic Web Component and React wrapper for rendering IPAB Bundle preview snapshots.                  |
| [`@ipab/mcp-apps-sdk`](./packages/mcp-apps-sdk)           | Layer 1 zero-port MCP Apps SDK and pure browser view client for IPAB applications.                               |
| [`@ipab/open-sdk`](./packages/open-sdk)                   | Layer 2 IPAB Open document domain framework (Viewer & Editor) built on `@ipab/app-sdk` and `@ipab/mcp-apps-sdk`. |
| [`@ipab/web-app-sdk`](./packages/web-app-sdk)             | Local browser bridge for trusted Node IPAB applications.                                                         |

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
