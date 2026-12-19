# `@ipab/app-sdk` — Kernel ABI 1.0 §5 draft architecture and test plan

**Decision for joint review:** add a Node-only `@ipab/app-sdk/kernel` entry
point, not a replacement for the `0.1.0` root yet. This is a
[feature-branch implementation](./app-sdk-abi-1.0-handoff.md), not a shipped
export. The normative process and pipe contracts are in
`ipab-kernel/spec/kernel-abi-1.0.md` §§5.1–5.2; §6 defines event delivery.
`@ipab/kernel-client@0.1.0` owns the public wire types and workbench API. The
SDK adapts the child pipes; it does not implement a second control client.

## Process boundary and public API

Use exactly `title`, `description`, `entry`, `type`, `preview` in the app's
`.bundle.yaml` for this migration. Supply real in-bundle paths for the `.mjs`
entry, type definition and preview. Ship dependencies with the bundle. Kernel
executes `node -- <entry> ...argv`, without a shell or install. Only explicit
`session.start({ appCid, argv })` arguments and subsequent `request`/`notify`
payloads carry business input. Arguments are visible in session snapshots; never
pass secrets.

The entire proposed subpath declaration is:

```ts
import type { KernelClient, Payload } from "@ipab/kernel-client";

export interface KernelAppContext {
  readonly client: KernelClient;
  readonly argv: readonly string[];
  readonly signal: AbortSignal;
  readonly emit: (payload: Payload) => Promise<void>;
}

export interface KernelApp {
  request(ctx: KernelAppContext, payload: Payload): Payload | Promise<Payload>;
  notify?(ctx: KernelAppContext, payload: Payload): void | Promise<void>;
  stop?(ctx: KernelAppContext): void | Promise<void>;
}

export declare function runKernelApp(app: KernelApp): Promise<void>;
```

Call `await runKernelApp(app)` once at module top level. Imports have no side
effects. The runner owns stdin/stdout and passes one context with a frozen
`process.argv.slice(2)` snapshot. `IPAB_KERNEL_ENDPOINT` is the sole
Kernel-injected environment variable. Reject a missing or blank value before
dispatch; after narrowing, construct exactly one
`new KernelClient({ endpoint: process.env.IPAB_KERNEL_ENDPOINT })`. No
state-directory fallback, injected globals, implicit handshake or guessed
session ID. Handlers pass `{ signal: ctx.signal }` to cancellable client calls.
The app can check its workbench with `ctx.client.kernel.ping()` and
`ctx.client.kernel.inspect()`; construction alone does not establish readiness.

## Pipe state machine

Private notation using `Id` and `Payload` from the client (not new exports):

```ts
type Down =
  | { kind: "request"; id: Id; payload: Payload }
  | { kind: "notify"; payload: Payload }
  | { kind: "stop" };
type Up =
  | { kind: "response"; id: Id; payload: Payload }
  | { kind: "message"; payload: Payload };
```

**Starting → running.** After context creation, read bytes continuously. Each
direction uses one UTF-8 JSON object plus LF, **at most 131,072 bytes including
LF**. Split on LF across arbitrary chunks; fail as soon as the unfinished line
leaves no room for LF. Parse complete records with the client's
`parseStrictJson` and check exact fields, direction, lowercase UUIDv4 IDs and
`Payload` shape `{ data: string }`. Require canonical unpadded base64url (decode
and compare re-encoding), at most 65,536 decoded bytes. These are opaque bytes,
not necessarily JSON; use CIDs for large content. Check outgoing shapes and
encoded size before writing anything.

**Running.** Never await a handler in the input loop.

- Capture each request ID privately until its reply is written. Invoke `request`
  concurrently; on success queue exactly one `response` with that same ID in
  completion order. Duplicate active IDs are fatal. Kernel matches
  `(sessionId, id)` and drops late/unknown replies; a caller timeout does not
  send a cancellation frame. Never retry or broadcast responses.
- Invoke `notify` once if present, otherwise ignore. No reply. The caller's
  acknowledgement means the line was written, not that processing completed.
- `emit` queues one unsolicited `message` and resolves on local write
  completion, not subscriber receipt. Kernel exposes it as `session.message`
  over SSE. There is no Up `event`, log, error or stop acknowledgement.
- One writer serializes complete lines, observes write callbacks and waits for
  `drain` under backpressure. Finish a started line or close the pipe; never
  append another record to a partial write. Proposed SDK overload policy: allow
  64 active handlers and 1 MiB outstanding output per process; fail closed on
  overflow rather than queue without bound or block stop reads. These are local
  limits, not Kernel's 32 waiting requests per session.

**Running → stopping → exited.** The first `stop` or clean stdin EOF starts the
same one-shot shutdown. Kernel normally sends `stop` then closes stdin; do not
wait for both. Stop dispatch, reject new emits, abort the shared signal, invoke
`stop` once and release app resources (including children). Observe pending
handlers, suppress new replies after cancellation and flush already accepted
writes. Ignore repeat shutdown triggers. Remove stream listeners; resolve and
exit 0 on successful cleanup. No veto. The process watchdog is unreferenced
after cleanup so it only fires if other app handles prevent natural exit.

Kernel's five seconds start at its stop decision, not at frame delivery. Use a
single local four-second watchdog from first observation, including cleanup and
drain; never renew it. Keep the event loop responsive and finish promptly. On
expiry close the pipes and force a nonzero exit, not false success. A blocked
event loop or delayed delivery can still trigger Kernel's hard kill.
`session.kill` provides no cleanup guarantee.

**Failure.** Blank, malformed, oversized or truncated lines (including partial
EOF), invalid results, stream errors and unexpected handler failures are fatal.
Reject pending writes on channel failure, abort work and use the same bounded
cleanup if initialized. Report diagnostics only to stderr; reject the runner and
set a nonzero exit code. Expected shutdown cancellation is not a fault. Business
failures must be returned as app-defined `Payload` values, never thrown as a new
wire envelope.

## Package transition

1. During review keep `packages/app-sdk/src/{index,types,protocol}.ts`, `.` and
   `./protocol` intact, including the singleton `IpabAbiError`. MCP Apps uses
   channels and `readBoundedStream`; Open and Viewer rely on context and Open
   extensions; Web App uses shutdown negotiation. All four import the root. Do
   not emulate these contracts over §5.
2. Implement `src/kernel/index.ts` (public API), `codec.ts` (private validation)
   and `runner.ts` (dispatch, writer, shutdown). Map `./kernel` to
   `./dist/kernel/index.js` and `./dist/kernel/index.d.ts`. Add the client via
   `catalog:` pinned to `0.1.0` and update the lockfile and package smoke
   dependency checks together. Only Node built-ins and the client enter this
   graph. No legacy protocol imports, Web/MCP UI SDKs, cross-repo links or
   reverse dependencies.
3. `@ipab/app-protocol` is deprecated in `0.3.0`; its existing `0.1.0`
   dependency serves legacy exports only. After the main repository's Step 4 and
   migration of all sibling consumers, promote the same kernel module to `.` in
   a coordinated breaking `0.2.0` or `0.3.0` release. Keep `./kernel` as an
   alias and retire the old root helpers, `./protocol` and legacy dependency
   together. No release is part of this draft.

## Test plan — required evidence before promotion

### Unit and package tests

- Cover missing/blank endpoints, exact client endpoint, unchanged Unicode, empty
  and flag-like arguments, single ownership and import-time inactivity.
- Exercise split UTF-8, multiple lines per chunk, empty binary data, 64 KiB and
  one byte over, valid whitespace-padded 128 KiB lines including LF and one byte
  over, and unterminated input. Reject invalid UTF-8, duplicate/unknown keys,
  wrong directions, bad IDs and noncanonical data. Verify outbound failures
  write no partial data.
- Hold request A while B completes; check IDs, one reply each, duplicate active
  IDs, notification silence and concurrent messages under backpressure. Exercise
  overload, broken pipes, handler rejection and stderr isolation.
- Test stop alone, EOF alone, both in sequence, repeated stop, cancellation
  during work, stalled drain and hanging cleanup. Assert one cleanup, no late
  writes, bounded elapsed time and correct exit status in child tests.
- Run workspace checks and packed import smoke tests for both old and new entry
  points; preserve sibling tests and legacy error identity.

### Mandatory real-kernel acceptance gate

No mocks, direct child spawn or skipped fixture count as a pass.

1. Start an isolated real `@ipab/kernel@0.1.0` with Node available. Load and
   authorize a self-contained test bundle by CID. Use the published client to
   call `session.start({ appCid, argv })`. Save the session ID and cursor;
   consume `subscribeEvents` for this session from that cursor. A `running`
   snapshot is not readiness.
2. Send a readiness `session.request`. In that handler, use the injected
   endpoint through the runner. Require both `kernel.ping` and `kernel.inspect`
   to succeed. Report the observed `deviceId`, ABI version and argv via a
   fixture `message`; compare with host inspection and original arguments and
   await the readiness response. Do not echo the endpoint.
3. Issue `session.request` A with a finite timeout. Wait for an app `message`
   confirming A is held. Issue B and require B's distinct bytes to return while
   A is pending. Send `session.notify` to release A. Require one notification
   marker via `session.message` and A's correct reply. Neither response may
   appear on SSE.
4. Time `session.stop` through observed `exited` via state events or
   `session.inspect`, not just stop acknowledgement. Require one cleanup marker
   on stderr via `session.readLogs`, exit `{ kind: "code", code: 0 }` within
   five seconds and no forced kill. Bound all waits, close the subscription and
   tear down the fixture even on failure.
