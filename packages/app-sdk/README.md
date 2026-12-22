# @ipab/app-sdk

Layer 0 Kernel ABI 1.0.0 runtime runner and single-entry facade for IPAB
applications. Requires Node.js >=22.20.0. Re-exports the canonical Kernel ABI
1.0.0 stdio NDJSON protocol from
[`@ipab/app-protocol`](https://www.npmjs.com/package/@ipab/app-protocol) and the
Kernel HTTP/SSE client from
[`@ipab/kernel-client`](https://www.npmjs.com/package/@ipab/kernel-client) while
providing `runKernelApp`. See the repository
[release guide](https://github.com/silvermoon-work/ipab-sdk/blob/main/CONTRIBUTING.md#releasing)
for publishing conventions.

## Installation

`@ipab/app-sdk@0.2.0-rc.0` is a Kernel ABI 1.0.0 prerelease published under the
`rc` dist-tag (`latest` remains `0.1.0`). Pin the exact prerelease version:

```sh
pnpm add @ipab/app-sdk@0.2.0-rc.0
```

## Exports

`@ipab/app-sdk` exposes a single root entry point (`.` plus `./package.json`):

- **Runner**: `runKernelApp`, plus types `KernelApp` and `KernelAppContext`.
- **Canonical protocol (`@ipab/app-protocol@0.3.0-rc.0`)**: `AppProtocolError`,
  `parseDownFrame`, `encodeUpFrame`, `encodePayloadBytes`, `decodePayloadBytes`,
  `isId`, `isPayload`, `readKernelEndpoint`, `validateArgv`, constants
  (`KERNEL_ENDPOINT_ENV`, `MAX_FRAME_BYTES`, `MAX_PAYLOAD_BYTES`,
  `MAX_ARGV_ITEMS`, `MAX_ARGV_BYTES`, `MAX_ARGV_JSON_BYTES`, `STOP_GRACE_MS`),
  and types (`AppProtocolErrorCode`, `AppEnv`, `KernelEndpoint`, `Id`,
  `BytesBase64Url`, `Payload`, `Down`, `Up`, `DownFrame`, `UpFrame`,
  `DownRequestFrame`, `DownNotifyFrame`, `DownStopFrame`, `UpResponseFrame`,
  `UpMessageFrame`).
- **Kernel client (`@ipab/kernel-client@0.3.0`)**: `KernelClient`,
  `KernelApiError`, `KernelProtocolError`, and types `KernelClientOptions`,
  `CallOptions`.

The canonical `@ipab/app-protocol` owns frame parsing, encoding, constants,
environment/argv validation, and `AppProtocolError`. `@ipab/kernel-client` owns
the Kernel HTTP/SSE client and its error classes.

## Minimal Usage (`.mjs`)

```js
// app.mjs
import {
  decodePayloadBytes,
  encodePayloadBytes,
  runKernelApp,
} from "@ipab/app-sdk";

await runKernelApp({
  async request(ctx, payload) {
    const text = new TextDecoder().decode(decodePayloadBytes(payload));
    const pong = await ctx.client.kernel.ping({ signal: ctx.signal });
    return encodePayloadBytes(
      new TextEncoder().encode(JSON.stringify({ text, pong })),
    );
  },
  async stop() {
    // Graceful cleanup before process exit
  },
});
```

Optional handlers and context helpers: `notify(ctx, payload)` handles
fire-and-forget notifications; `ctx.emit(payload)` sends an outbound `message`
frame; `ctx.argv` exposes the validated frozen `process.argv.slice(2)`; and
`ctx.signal` aborts when shutdown begins (pass `{ signal: ctx.signal }` to
`ctx.client` calls).

## Stdio, Limits & Lifecycle Rules

- **Startup & stdio**: `runKernelApp` validates handler shape, reads
  `IPAB_KERNEL_ENDPOINT` via `readKernelEndpoint`, validates
  `process.argv.slice(2)` via `validateArgv`, constructs
  `new KernelClient({ endpoint })`, reads LF-delimited NDJSON `DownFrame`s from
  `stdin`, and writes `UpFrame`s exclusively to `stdout`. Diagnostics go to
  `stderr` and never print endpoint URLs, raw argv, or payloads.
- **Protocol frame vs. payload limits**: `MAX_FRAME_BYTES` is **128 KiB**
  (131,072 bytes, including the trailing LF `0x0a`). `MAX_PAYLOAD_BYTES` is **64
  KiB** (65,536 raw bytes before base64url encoding). Oversized or malformed
  frames fail closed with `AppProtocolError`.
- **Local SDK runtime limits** (separate from protocol limits): outbound
  `stdout` writes are serialized in FIFO order with a **1 MiB** (1,048,576 byte)
  total queued + in-flight output buffer cap and a **1,000 ms** per-write
  completion deadline (including queue wait time). At most **64** concurrent
  `request` / `notify` handlers may be active; a 65th fails closed.
- **Failure & exit semantics**: startup validation errors, malformed/oversized
  frames, trailing partial bytes on `stdin` EOF, duplicate active request IDs,
  unhandled handler errors, output queue overload (> 1 MiB), `stdout` write
  timeouts (> 1 s), or unexpected `stdout` closure trigger fail-closed shutdown,
  set `process.exitCode = 1`, and reject `runKernelApp`.
- **Graceful shutdown & watchdog**: on the first `stop` frame or clean `stdin`
  EOF, `runKernelApp` atomically transitions to `stopping`, stops reading new
  frames and rejects new `ctx.emit()` calls, arms a single non-refreshable
  **4,000 ms** watchdog (strictly below the Kernel's `STOP_GRACE_MS = 5,000 ms`
  grace window), aborts `ctx.signal` once, invokes `app.stop(ctx)` at most once,
  waits for active handlers to settle, and flushes queued `stdout` writes when
  healthy. Clean shutdown resolves with exit code `0`; exceeding the 4 s
  watchdog destroys streams and force-exits with code `1`. On Windows non-TTY
  `stdout`, writes go through an async `fd: 1` stream so a full OS pipe cannot
  block the main event loop.

## Migrating from `0.1.0` to `0.2.0-rc.0`

`0.2.0-rc.0` is a breaking change for Kernel ABI 1.0.0 with no `0.1.0`
compatibility shims:

- Removed `globalThis.ipab`, `getAppContext`, `IpabAbiError`,
  `readBoundedStream`, `requireOpenExtension`, `requireRawBlockExtension`, and
  all `./protocol` and `./kernel` subpath exports. Import everything from the
  root `@ipab/app-sdk` entry point.
- Replace global-context app entry points with
  `runKernelApp({ request, notify?, stop? })`, using `ctx.client`
  (`KernelClient`), `ctx.emit(payload)`, `ctx.argv`, and `ctx.signal`.
- Catch `AppProtocolError` (with `.code`) for protocol, endpoint, and argv
  errors, and `KernelApiError` / `KernelProtocolError` for Kernel HTTP/SSE
  errors.
- Upper-layer SDKs (`@ipab/mcp-apps-sdk@0.2.0-rc.0`,
  `@ipab/open-sdk@0.2.0-rc.0`, `@ipab/viewer-sdk@0.3.0-rc.0`,
  `@ipab/web-app-sdk@0.2.0-rc.0`) have been migrated to
  `@ipab/app-sdk@0.2.0-rc.0`.
