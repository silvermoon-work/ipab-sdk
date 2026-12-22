# @ipab/open-sdk

Layer 2 IPAB Open document domain framework built on `@ipab/app-sdk` (Kernel ABI
1.0.0), `@ipab/mcp-apps-sdk`, and `@ipab/viewer-sdk`.

## Two-tier single-package architecture: Viewer / Editor

`@ipab/open-sdk` delegates its read-only Viewer tier to `@ipab/viewer-sdk` and
adds the writable Editor tier with immutable content derivation (`derive`) and
CAS-protected namespace submission (`submit`).

| Subpath                        | Side    | Purpose                                                                                                                                                                                                 |
| ------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ipab/open-sdk/viewer`        | Node    | Re-exports `@ipab/viewer-sdk` (`defineViewer`, `createViewerSession`, `createViewerMcpServer`, `createViewerKernelApp`, `runViewer`, `parseViewerInput`, `supportedTypes`, `createKernelBundleLoader`). |
| `@ipab/open-sdk/viewer/view`   | Browser | Re-exports `@ipab/viewer-sdk/view` (`bootViewer` / `bootViewerView`, `ViewerRuntime`, `ViewerSessionMeta`, `ViewerBundleInfo`).                                                                         |
| `@ipab/open-sdk/editor`        | Node    | Writable Editor API: `defineEditor`, `createOpenSession`, `createKernelOpenStorage`, `createNamespaceSubmitHandler`, `createEditorMcpServer`, `createEditorKernelApp`, `runEditor`, `parseOpenInput`.   |
| `@ipab/open-sdk/editor/view`   | Browser | Writable Editor runtime: `bootEditorView`, `EditorViewRuntime`, `OpenSessionMeta`, `OpenSessionViewState`, `connectMcpAppView`, `createEmbeddedSessionHostBridge`.                                      |
| `@ipab/open-sdk/mcp-apps`      | Node    | Low-level MCP server builders (`createViewerMcpServer`, `createEditorMcpServer`, `createAppAssetReader`).                                                                                               |
| `@ipab/open-sdk/mcp-apps/view` | Browser | Combined browser entrypoint exporting `bootViewerView` and `bootEditorView`.                                                                                                                            |
| `@ipab/open-sdk` (`.`)         | Node    | Combined root entrypoint exporting both Viewer and Editor Node APIs.                                                                                                                                    |

## Derive and CAS Submit Model

Under Kernel ABI 1.0, `@ipab/open-sdk` separates immutable content derivation
from mutable namespace updates. Both `derive` and `submit` are injected by the
application/host (via `createOpenSession`, `createEditorKernelApp`, or
`runEditor`):

1. **`apply(operator, input)`** — mutates the in-memory model, validates against
   `editor.model`, bumps `revision`, clears any stale `derivedCid`, and marks
   `dirty = true`.
2. **`derive()`** — invokes the application-injected `derive` handler (for
   example, packing the new Bundle into a CAR and uploading it via
   `client.uploadCar`), verifies the derived Bundle by reading it back via
   `storage.openBundle`, records `derivedCid`, and returns
   `{ status, bundleCid, baseCid, revision }` without touching any namespace
   path.
3. **`submit({ expectedBundleCid?, signal? })`** — does **not** auto-derive:
   when `dirty === true`, `derive()` must be called first (otherwise `submit()`
   throws). It invokes the application-injected `submit` handler — typically
   `createNamespaceSubmitHandler({ client, path, expectedHead, createNew? })`,
   which atomically commits via `client.content.commit` with `expectedHead` and
   `expect: { kind: "equal", cid: baseCid }` (or `{ kind: "absent" }` when
   `createNew: true`). On CAS conflict (`409` / `content.headConflict` /
   `content.pathConflict`), it returns
   `{ status: "conflict", baseCid, bundleCid, revision, headCid, path, reason? }`
   while preserving `dirty = true` and `derivedCid` so the caller can resolve or
   retry.
