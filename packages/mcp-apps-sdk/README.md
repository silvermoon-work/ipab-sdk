# @ipab/mcp-apps-sdk

Layer 1 zero-port MCP Apps SDK and pure browser view client for IPAB
applications running on Kernel ABI 1.0.0. Requires Node.js >=22.20.0. Built on
top of Layer 0
[`@ipab/app-sdk`](https://github.com/silvermoon-work/ipab-sdk/blob/main/packages/app-sdk/README.md),
it connects an official `McpServer` directly over `KernelApp`
(`request`/`notify`/`stop` + `ctx.emit`) instead of opening local HTTP ports,
and provides a zero-dependency browser client for sandboxed `ui://` views. For
read-only document viewers, build on
[`@ipab/viewer-sdk`](https://github.com/silvermoon-work/ipab-sdk/blob/main/packages/viewer-sdk/README.md);
for Open document workflows (editing, derive, submit), build on
[`@ipab/open-sdk`](https://github.com/silvermoon-work/ipab-sdk/blob/main/packages/open-sdk/README.md);
for standalone non-MCP local Web Apps, use
[`@ipab/web-app-sdk`](https://github.com/silvermoon-work/ipab-sdk/blob/main/packages/web-app-sdk/README.md).

## Embedding a child Session

Declare `capabilities: [session.embed]` at the top level of `ipab.yaml`. The
host must list the **built App CID** in the comma-separated
`IPAB_SESSION_EMBED_ALLOWLIST` and restart the Daemon. A rebuild with a new CID
requires a new grant. Each container in a chain needs its own grant; the legacy
`maxEmbedDepth` setting no longer governs authorization.

On the Node side, use `await context.openChannel("ipab.embed/v1")` and send
JSON-RPC `open` with `params: { kind: "target", target: bundleCid }`. Use a
complete CID or a permitted `ipab://` URI, not a local path or session ID. Relay
`rpc`, `events` and `detach` only for the returned attachment. Do not retry
`CHANNEL_FORBIDDEN` through Console APIs. An older host may instead report
`CHANNEL_UNSUPPORTED` or `CHANNEL_NOT_FOUND`.

**Breaking change:** narrow the returned handle by `uiKind`. For MCP Apps, pass
the live client returned by `connectMcpAppView` that the parent uses for its own
context, not a copy or a separate connection. Reuse that client for siblings,
but use a fresh iframe for each mount. For `web-app` and `none`, pass only the
handle to get a degraded bridge.

```ts
import { createEmbeddedSessionHostBridge } from "@ipab/mcp-apps-sdk/view";

const bridge =
  handle.uiKind === "mcp-app"
    ? createEmbeddedSessionHostBridge({
        handle,
        parentView: view,
        iframe,
        transport,
      })
    : createEmbeddedSessionHostBridge({ handle });
```

Keep `frameUrl` unchanged, including its query: identical assets may have
different frame policies. Never log or persist the URL. Keep the sandbox and
report CSP failures instead of falling back to `srcdoc`.

- The bridge routes only `tools/call` and `resources/read` to the child
  attachment. Model context goes to the outer host, **not** a child cache. Set
  `allowMessages: true` per trusted bridge to also permit a single user text
  block via `ui/message`. Neither route falls back to the Daemon.
- Ping is local. Opt into `onLog` and `openLink` independently; the latter
  receives absolute HTTP(S) URLs and must return `true` only after approval and
  successful opening. To enable mode requests, supply both
  `availableDisplayModes` (including the initial mode) and `requestDisplayMode`
  returning the actual mode. Map relevant changes from `onHostContextChanged` to
  `bridge.updateControlParams`; outer context is not copied to children.
- Deliver the triggering tool execution **only** to its owning ready bridge:
  `notifyToolInputPartial({ arguments: args })` zero or more times,
  `notifyToolInput({ arguments: args })` once, then `notifyToolResult(result)`.
  `notifyToolCancelled({ reason })` ends the sequence instead of a result. These
  return `false` if not delivered; there is no buffering or broadcast. Views can
  handle partial inputs with `onToolInputPartial`.
- Before removing a frame, `await bridge.teardown("tab closed")`. The bridge
  stops business traffic immediately, waits for acknowledgement (default
  `teardownTimeoutMs: 1000`), and releases itself even on error or timeout. In
  `finally`, remove the frame and send `detach` through the owning channel.
  Acknowledgement is not a save or process shutdown. Use `bridge.dispose()`
  **instead** for forced synchronous cleanup when waiting is impossible.

Read-only attachments allow explicitly safe queries, not mutations. After a
successful `save`, `events.snapshot.retainedBundleCid` identifies the latest
Bundle retained for this attachment. Unlike `confirmedCid`, it confirms that the
parent can read the saved version even after detach. Earlier successful versions
remain readable until the parent run ends; this is neither permanent pinning nor
permission to write a path.

## Installation

```sh
pnpm add @ipab/mcp-apps-sdk @ipab/app-sdk
```

Runtime dependencies include `@ipab/app-sdk`, `@modelcontextprotocol/sdk`, and
`zod`.

For static View hosting, set `assetEntry` to the HTML path inside the App Bundle
(such as `resources/mcp/viewer.html`) or relative to the view's `assetRoot`
(such as `viewer.html`). By default, the Daemon serves the `resources/mcp`
subtree (`DEFAULT_MCP_APP_ASSET_ROOT`) at `/ui/r/<assetsBundleCid>/` and strips
that prefix when resolving the frame URL. Apps can override this directory per
app or per view via `assetRoot` (any non-hidden subdirectory under `resources/`,
validated with `normalizeAssetRoot`).

`renderHtml` is optional when `assetEntry` is provided: the default
implementation reads `assetEntry` (joining `assetRoot ?? "resources/mcp"` when
not already prefixed with `resources/`) via `readAppAsset` and decodes it as
UTF-8. Provide a custom `renderHtml` to override or generate HTML dynamically.

## Exports

- `@ipab/mcp-apps-sdk`: server-side MCP Apps SDK (`defineMcpApp`,
  `createMcpAppServer`, `createMcpKernelApp`, `startMcpApp`,
  `createAppAssetReader`, `validateAppCid`, `parseAppCidFromArgv`,
  `readBoundedStream`, `normalizeAssetPath`, `normalizeAssetRoot`,
  `hasMcpAppsUiCapability`, `normalizeCsp`) and protocol constants
  (`DEFAULT_MCP_APP_ASSET_ROOT`, `MCP_APPS_PROTOCOL_VERSION`,
  `MCP_APPS_EXTENSION_ID`, `MCP_APPS_MIME_TYPE`, `MAX_MCP_APP_ASSET_BYTES`,
  `DEFAULT_MCP_REQUEST_TIMEOUT_MS`, `MAX_MCP_CONCURRENT_REQUESTS`,
  `DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS`).
- `@ipab/mcp-apps-sdk/view`: zero-dependency browser view client
  (`connectMcpAppView`, `McpAppRpcError`, `MCP_APPS_PROTOCOL_VERSION`) for
  sandboxed MCP App iframes.

## Minimal Usage

### Server (`@ipab/mcp-apps-sdk`)

```ts
import { z } from "zod";
import { defineMcpApp, startMcpApp } from "@ipab/mcp-apps-sdk";

const mcpApp = defineMcpApp({
  serverInfo: { name: "hello-mcp-app", version: "0.1.0" },
  views: [
    {
      name: "main-view",
      resourceUri: "ui://hello/index.html",
      async renderHtml({ readAppAsset, signal }) {
        const bytes = await readAppAsset!("resources/ui/index.html", {
          signal,
        });
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      },
    },
  ],
  tools: [
    {
      name: "greet",
      description: "Return a greeting message",
      inputSchema: z.object({ name: z.string() }).strict(),
      viewUri: "ui://hello/index.html",
      visibility: ["model", "app"],
      handler(input) {
        const { name } = input as { name: string };
        return {
          content: [{ type: "text", text: `Hello, ${name}!` }],
          structuredContent: { greeting: `Hello, ${name}!` },
        };
      },
    },
  ],
});

await startMcpApp({ mcpApp });
```

### Browser View (`@ipab/mcp-apps-sdk/view`)

```ts
import { connectMcpAppView } from "@ipab/mcp-apps-sdk/view";

const view = await connectMcpAppView({
  appInfo: { name: "hello-mcp-app-view", version: "0.1.0" },
  onToolResult(params) {
    console.log("Tool result:", params);
  },
});

const result = await view.callTool("greet", { name: "IPAB" });
await view.updateModelContext({
  content: [{ type: "text", text: "Greeting result for IPAB" }],
  structuredContent: result.structuredContent,
});
```

#### Model Context Normalization

`updateModelContext` and `scheduleModelContext` normalize `content` and
`structuredContent` into `{ type: "text", text }` entries on the
`ui/update-model-context` wire payload and never send wire `structuredContent`:

- A single non-empty `content` item combined with `structuredContent` collapses
  into one Markdown text block (the verbatim text followed by `"\n\n"` and a
  CommonMark fenced `json` code block formatted with
  `JSON.stringify(structuredContent, null, 2)` and dynamically expanded backtick
  fences), so hosts like VS Code render one concise attachment bubble instead of
  an extra `UI Data` bubble.
- Multiple non-empty `content` items are preserved verbatim (without `trim()` or
  heading prefixes) as independent `{ type: "text", text }` entries in order
  (rendered as separate context bubbles in hosts like VS Code); strictly empty
  `""` items are omitted. If `structuredContent` is also supplied alongside
  multiple items, it is appended as an additional fenced `json` text block (so
  multi-bubble callers that want exactly _N_ bubbles should embed per-item
  details in each `content[i].text` and omit top-level `structuredContent`).
- Passing `null`, `{}`, `{ content: [] }`, or only empty text items clears only
  this source. Each snapshot contains the parent's blocks first and then child
  subtrees in registration order. Only an entirely empty snapshot sends
  `{ content: [] }`. Removing a bridge also removes its contribution.
- Context must be JSON (no cycles, `undefined`, non-finite numbers or BigInt).
  Pending scheduled updates are flushed before `sendMessage`. A failed update
  rejects the batch and blocks messages until a new snapshot succeeds. Failed
  messages are never retried automatically.
