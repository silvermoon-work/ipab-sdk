# IPAB Node App Template (`node`)

Official project template for minimal Layer 0 Node.js IPAB Apps.

## Render

From the SDK checkout root, use the
[compatible CLI and daemon](../../README.md#app-templates):

```powershell
& $ipab --state-dir $stateDir template render .\templates\node my-node-app -o ..\my-node-app --no-refresh
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `cliDependency`: `@ipab/cli` devDependency version (default defined in
  `template.yaml`).

## Build

```sh
cd ../my-node-app
pnpm install
pnpm typecheck
pnpm build
```
