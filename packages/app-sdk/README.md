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

```sh
pnpm add @ipab/app-sdk
```

## Exports

`@ipab/app-sdk` exposes a single root entry point (`.` plus `./package.json`):

- **Runner**: `runKernelApp`, plus types `KernelApp` and `KernelAppContext`.
- **Canonical protocol (`@ipab/app-protocol`)**: `AppProtocolError`,
  `parseDownFrame`, `encodeUpFrame`, `encodePayloadBytes`, `decodePayloadBytes`,
  `isId`, `isPayload`, `readKernelEndpoint`, `validateArgv`, constants
  (`KERNEL_ENDPOINT_ENV`, `MAX_FRAME_BYTES`, `MAX_PAYLOAD_BYTES`,
  `MAX_ARGV_ITEMS`, `MAX_ARGV_BYTES`, `MAX_ARGV_JSON_BYTES`, `STOP_GRACE_MS`),
  and frame/error types (`AppProtocolErrorCode`, `DownFrame`, `UpFrame`,
  `RequestFrame`, `NotifyFrame`, `StopFrame`, `ResponseFrame`, `MessageFrame`,
  `Payload`).
- **Kernel client (`@ipab/kernel-client`)**: `KernelClient`, `KernelApiError`,
  `KernelProtocolError`, and client/API types.

The canonical `@ipab/app-protocol` owns frame parsing, encoding, constants,
environment/argv validation, and the `AppProtocolError` constructor.
`@ipab/kernel-client` owns the Kernel HTTP/SSE client and its error classes.

## Minimal Usage

```ts
import {
  runKernelApp,
  encodePayloadBytes,
  decodePayloadBytes,
} from "@ipab/app-sdk";

await runKernelApp({
  async request(ctx, payload) {
    const text = new TextDecoder().decode(decodePayloadBytes(payload));
    const head = await ctx.client.getHead();
    return encodePayloadBytes(
      new TextEncoder().encode(JSON.stringify({ text, head })),
    );
  },
  async stop() {
    // Graceful cleanup before process exit
  },
});
```

### Stdio & Lifecycle Rules

- `runKernelApp` reads `IPAB_KERNEL_ENDPOINT` via `readKernelEndpoint`, opens a
  `KernelClient`, and processes LF-delimited NDJSON frames on `stdin` while
  writing NDJSON response/message frames exclusively to `stdout`.
- Frames exceeding `MAX_FRAME_BYTES` (1 MiB including the trailing LF) or
  malformed lines trigger an immediate non-zero exit (`code 1`) with an
  `AppProtocolError` diagnostic on `stderr` (never leaking endpoint tokens or
  raw argv).
- `stop` frames invoke `app.stop()` at most once (idempotent) and close `stdin`
  cleanly.
