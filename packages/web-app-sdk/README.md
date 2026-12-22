# @ipab/web-app-sdk

A standalone local Web App SDK for **trusted Node IPAB Apps** running on Kernel
ABI 1.0.0 via
[`@ipab/app-sdk`](https://github.com/silvermoon-work/ipab-sdk/blob/main/packages/app-sdk/README.md).
Requires Node.js >=22.20.0.

This is not a Node sandbox and does not make an untrusted application safe. The
browser author page runs in an opaque `sandbox="allow-scripts allow-forms"`
iframe; the framework host never imports author modules. Only explicitly named
backend methods are exposed. `allow-forms` enables JavaScript-managed `submit`
events and `preventDefault()`; the iframe CSP retains `form-action 'none'` to
prohibit network form navigation.

An optional `renderFrontend({ signal }): Promise<string>` hook replaces only
`/frame/index.html` with dynamically rendered HTML (maximum 8 MiB, `no-store`).
It retains the opaque iframe and asset CSP; static assets remain immutable.
Failures produce HTTP 500 and a backend diagnostic.

```ts
import { defineWebAppMethod, runWebApp } from "@ipab/web-app-sdk";

const text = {
  parse(value: unknown): string {
    if (typeof value !== "string") throw new Error("Expected text");
    return value;
  },
};

await runWebApp({
  frontendRoot: "resources/web",
  handlers: {
    greet: defineWebAppMethod({
      request: text,
      response: text,
      handle(input, { signal, emit }) {
        signal.throwIfAborted();
        emit("greeting", { name: input });
        return `Hello, ${input}!`;
      },
    }),
  },
});
```

## Kernel ABI 1.0.0 Control Protocol

`createWebKernelApp(options)` returns a `KernelApp` (`start`, `request`, `stop`)
and `runWebApp(options)` delegates directly to `runKernelApp(...)` from
`@ipab/app-sdk`:

- **`{"op":"web.start"}`** binds `127.0.0.1:0` (idempotent if already running)
  and replies with `{"ok":true,"url":"http://127.0.0.1:<port>/"}`. The URL is
  never printed to `stdout`, `stderr`, or `onDiagnostic`.
- **Asset streaming**: streams static frontend assets from the App Bundle via
  `ctx.client.downloadFile({ target: { root: appCid, path: "/..." } })` using
  `--app-cid` from `ctx.argv` or `options.appCid`, or a custom
  `options.readAsset(path, signal)` reader.
- **Browser launch**: `openBrowser` defaults to `false` under Kernel ABI 1.0.0
  so the Host controls browser opening; `--no-open` in `ctx.argv` always
  disables launching.
- **Single-phase `stop()`**: closes the HTTP server, aborts active calls,
  streams, and polls, and force-destroys remaining sockets within
  `shutdownTimeoutMs` (default `2500` ms, max `3000` ms).

The author browser entry is bundled locally with Vite using `base: "./"`:

```ts
import { connectWebApp } from "@ipab/web-app-sdk/browser";

const app = await connectWebApp();
const unsubscribe = app.onEvent(({ name, data }) => console.log(name, data));
const controller = new AbortController();
const greeting = await app.request("greet", "Ada", {
  signal: controller.signal,
});
unsubscribe();
app.close();
```

Both runtime parsers are mandatory and run before/after the handler. The
`defineWebAppMethod` helper keeps handler input/output typed; responses and
events must be finite plain JSON. By default, transport permits at most 64 KiB,
4096 JSON nodes, 16 nesting levels, 32 outstanding calls/session and 32 live
sessions. Individual methods may opt into larger responses via
`maxResponseBytes` (up to 8 MiB) and `maxResponseNodes` (up to 65,536) while
keeping requests bounded to 64 KiB. Oversized method payloads return fixed
`RequestTooLarge` or `ResponseTooLarge` errors without exposing backend
exception text. Events are bounded to 64 queued messages and 64 KiB total. Apps
that serve dynamic images, media, or downloads opt into `readResource` (exposed
at `GET /resources/<path>` with
`Content-Security-Policy: default-src 'none'; sandbox` and streaming
backpressure), and browser frontends may request host-mediated attachment
downloads via `connection.download("/resources/...")`.

Development: `pnpm --filter @ipab/web-app-sdk build`, `typecheck`, `test`, and
`test-coverage` use the shared runner/configuration.
