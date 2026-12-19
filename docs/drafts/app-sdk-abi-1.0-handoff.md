# App SDK ABI 1.0 — joint review with the `ipab` migration lead

**Feature branch `feat/app-sdk-abi-1.0-draft` only. NOT published to npm yet.**
The published `@ipab/app-sdk@0.1.0` does not provide `/kernel`.

- Review the [§5 adapter](./app-sdk-abi-1.0.md) using a local build. Bundle the
  `.mjs` entry and its dependencies; call `await runKernelApp(app)` once. Kernel
  supplies only `IPAB_KERNEL_ENDPOINT`. Reserve stdout for the runner.
- Agree on application payloads and readiness. `request` replies by ID; `notify`
  has no reply. `ctx.emit` sends `message` → `session.message`, not an `event`
  frame. Stop or EOF aborts work; release resources promptly within the
  four-second local watchdog (Kernel allows five seconds total).
- Keep `.` and `./protocol` unchanged for existing consumers. Coordinate root
  promotion and protocol retirement only after `ipab` Step 4 and sibling
  migration. No release or version change is authorized here.

QA: run `pnpm check`, then `pnpm --filter @ipab/app-sdk test-coverage` for the
real-kernel acceptance gate excluded from CI unit tests. Verify packed imports
separately with `pnpm test-package-smoke`.

## QA Acceptance

Accepted on 2026-12-20 by the independent QA Acceptance Sub-Agent for
`feat/app-sdk-abi-1.0-draft` only.

- `pnpm check` passed all workspace gates (419 CI tests passed; 27 intentionally
  excluded release-E2E tests).
- `pnpm --filter @ipab/app-sdk test` passed all 55 tests. Both
  `test/kernel-e2e.test.ts` acceptance tests also passed independently against
  real `@ipab/kernel@0.1.0`: authorized bundle, `session.start`,
  `IPAB_KERNEL_ENDPOINT`, NDJSON requests/notifications/messages, concurrent
  response correlation, and clean stop with one cleanup marker.
- Uncached `pnpm test` passed all 446 tests across six packages, with zero
  failures or skips. Legacy root/protocol sources and all sibling packages are
  unchanged.
- App SDK coverage passed the four 90% global thresholds: statements 94.69%,
  branches 92.09%, functions 95.52%, lines 94.58%.
- `pnpm test-package-smoke` passed for all six packed packages, including
  `/kernel` and existing exports. `/kernel` imports only Node builtins and the
  zero-runtime-dependency `@ipab/kernel-client@0.1.0`; no Web/MCP UI SDK
  dependencies.
- Local and origin `main` remain at `fff609e424e9967600be2dc837fe84eb0b03b329`.
  No merge, version change, release tag, or npm publication; only the feature
  branch is authorized for push.
