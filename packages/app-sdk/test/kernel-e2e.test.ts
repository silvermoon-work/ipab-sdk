import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { spawnKernel } from "@ipab/kernel";
import {
  KernelClient,
  type Change,
  type Process,
  type PublicJwk,
} from "@ipab/kernel-client";

const packageRoot = resolve(import.meta.dirname, "..");

interface Ed25519Identity {
  readonly privateKey: KeyObject;
  readonly publicJwk: PublicJwk;
  readonly keyId: string;
}

function generateEd25519Identity(): Ed25519Identity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawJwk = publicKey.export({ format: "jwk" });
  if (
    rawJwk.kty !== "OKP" ||
    rawJwk.crv !== "Ed25519" ||
    typeof rawJwk.x !== "string"
  ) {
    throw new Error("Unexpected Ed25519 public JWK shape");
  }
  const publicJwk: PublicJwk = {
    kty: "OKP",
    crv: "Ed25519",
    x: rawJwk.x,
  };
  // RFC 7638 canonical SHA-256 thumbprint for OKP/Ed25519
  const canonical = JSON.stringify({
    crv: publicJwk.crv,
    kty: publicJwk.kty,
    x: publicJwk.x,
  });
  const keyId = createHash("sha256")
    .update(canonical, "utf8")
    .digest("base64url");
  return { privateKey, publicJwk, keyId };
}

function signCompactJws(
  identity: Ed25519Identity,
  typ: "ipab-roster-v1+jws" | "ipab-decision-v1+jws",
  payload: unknown,
): string {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: "EdDSA", kid: identity.keyId, typ }),
    "utf8",
  ).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = sign(
    null,
    Buffer.from(signingInput, "ascii"),
    identity.privateKey,
  ).toString("base64url");
  return `${signingInput}.${sigB64}`;
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function unb64(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

async function waitForDaemonReady(
  client: KernelClient,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await client.kernel.ping();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error(
    `Timed out waiting for ipab-kernel daemon readiness: ${String(lastError)}`,
  );
}

async function collectJsFiles(
  dir: string,
  prefix: string,
): Promise<Array<{ bundlePath: string; content: Buffer }>> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: Array<{ bundlePath: string; content: Buffer }> = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await collectJsFiles(full, rel)));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      files.push({ bundlePath: rel, content: await readFile(full) });
    }
  }
  return files;
}

describe(
  "Mandatory Real-Kernel Acceptance Gate (@ipab/app-sdk/kernel)",
  { tags: ["release-e2e"] },
  () => {
    it("exits cleanly on stop even if the parent keeps stdin open", async () => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { runKernelApp } from "@ipab/app-sdk/kernel";
         await runKernelApp({ request: (_, p) => p, stop() { console.error("cleanup"); } });`,
        ],
        {
          cwd: packageRoot,
          env: { IPAB_KERNEL_ENDPOINT: "unused" },
          timeout: 4500,
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.stdin.write('{"kind":"stop"}\n');
      expect(await once(child, "close")).toEqual([0, null]);
      expect(stderr.trim()).toBe("cleanup");
    });

    it(
      "runs a real authorized .mjs app bundle importing @ipab/app-sdk/kernel against a live ipab-kernel daemon",
      { timeout: 30_000 },
      async () => {
        const runId = randomUUID().slice(0, 8);
        const workRoot = join(packageRoot, ".test-work", `kernel-e2e-${runId}`);
        const stateDir = join(workRoot, "state");
        const trustDir = join(workRoot, "trust-root");
        const rootJwkPath = join(trustDir, "root.jwk");

        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        await mkdir(trustDir, { recursive: true, mode: 0o700 });

        const coldRoot = generateEd25519Identity();
        const hotDevice = generateEd25519Identity();
        await writeFile(
          rootJwkPath,
          JSON.stringify(coldRoot.publicJwk),
          "utf8",
        );
        await chmod(rootJwkPath, 0o400);

        const daemonStderr: string[] = [];
        const daemon = spawnKernel(
          [
            "--state-dir",
            stateDir,
            "--trust-root",
            rootJwkPath,
            "--init-trust",
            "--node-bin",
            process.execPath,
          ],
          {
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        daemon.stderr?.on("data", (chunk: Buffer) => {
          daemonStderr.push(chunk.toString("utf8"));
        });

        const sseAbort = new AbortController();
        let sseLoop: Promise<void> | undefined;

        try {
          const client = new KernelClient({ stateDir });
          await waitForDaemonReady(client, 10_000);

          const hostInfo = await client.kernel.inspect();
          expect(hostInfo.abiVersion).toMatch(/^1\./);

          // 1. Install cold-root-signed Roster authorizing this device's hot key
          const rosterJws = signCompactJws(coldRoot, "ipab-roster-v1+jws", {
            root: coldRoot.keyId,
            generation: "1",
            epoch: "1",
            members: [
              {
                deviceId: hostInfo.deviceId,
                key: hotDevice.publicJwk,
              },
            ],
          });
          const authority = await client.trust.install({ roster: rosterJws });
          expect(authority.generation).toBe("1");
          expect(authority.epoch).toBe("1");

          // 2. Materialize a self-contained .mjs App Bundle importing built @ipab/app-sdk/kernel
          const kernelClientEntryPath = fileURLToPath(
            import.meta.resolve("@ipab/kernel-client"),
          );
          const kernelClientRoot = dirname(dirname(kernelClientEntryPath));
          const kernelClientPkgPath = join(kernelClientRoot, "package.json");

          const entryMjs = `import { runKernelApp } from "@ipab/app-sdk/kernel";

const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
const unb64 = (s) => Buffer.from(s, "base64url").toString("utf8");

let releaseA = null;
const gateA = new Promise((resolve) => {
  releaseA = resolve;
});

await runKernelApp({
  async request(ctx, payload) {
    const cmd = unb64(payload.data);
    if (cmd === "ready") {
      await ctx.client.kernel.ping({ signal: ctx.signal });
      const info = await ctx.client.kernel.inspect({ signal: ctx.signal });
      await ctx.emit({
        data: b64(JSON.stringify({
          kind: "ready-report",
          deviceId: info.deviceId,
          abiVersion: info.abiVersion,
          argv: [...ctx.argv],
        })),
      });
      return { data: b64("ready-ok") };
    }
    if (cmd === "hold-A") {
      await ctx.emit({ data: b64(JSON.stringify({ kind: "a-held" })) });
      await gateA;
      return { data: b64("reply-A-distinct") };
    }
    if (cmd === "req-B") {
      return { data: b64("reply-B-distinct") };
    }
    return { data: b64("unknown:" + cmd) };
  },
  async notify(ctx, payload) {
    const cmd = unb64(payload.data);
    if (cmd === "release-A") {
      await ctx.emit({ data: b64(JSON.stringify({ kind: "notify-received" })) });
      releaseA?.();
    }
  },
  stop() {
    process.stderr.write("e2e-cleanup-marker\\n");
  },
});
`;

          const bundleFiles: Array<{ bundlePath: string; content: Buffer }> = [
            {
              bundlePath: "/e2e-app/.bundle.yaml",
              content: Buffer.from(
                [
                  "title: Kernel ABI E2E App",
                  "description: Real-kernel acceptance fixture for @ipab/app-sdk/kernel",
                  "entry: entry.mjs",
                  "type: type.yaml",
                  "preview: preview.json",
                  "",
                ].join("\n"),
                "utf8",
              ),
            },
            {
              bundlePath: "/e2e-app/type.yaml",
              content: Buffer.from("contentType: application/json\n", "utf8"),
            },
            {
              bundlePath: "/e2e-app/preview.json",
              content: Buffer.from(
                JSON.stringify({ title: "Kernel ABI E2E App" }),
                "utf8",
              ),
            },
            {
              bundlePath: "/e2e-app/entry.mjs",
              content: Buffer.from(entryMjs, "utf8"),
            },
            {
              bundlePath: "/e2e-app/node_modules/@ipab/app-sdk/package.json",
              content: await readFile(join(packageRoot, "package.json")),
            },
            ...(await collectJsFiles(
              join(packageRoot, "dist", "kernel"),
              "/e2e-app/node_modules/@ipab/app-sdk/dist/kernel",
            )),
            {
              bundlePath:
                "/e2e-app/node_modules/@ipab/kernel-client/package.json",
              content: await readFile(kernelClientPkgPath),
            },
            ...(await collectJsFiles(
              join(kernelClientRoot, "dist"),
              "/e2e-app/node_modules/@ipab/kernel-client/dist",
            )),
          ];

          const changes: Change[] = [];
          for (const file of bundleFiles) {
            const receipt = await client.uploadFile(file.content);
            changes.push({
              kind: "bind",
              path: file.bundlePath,
              cid: receipt.cid,
              expect: { kind: "absent" },
            });
          }

          const commit = await client.content.commit({
            expectedHead: hostInfo.headCid,
            changes,
          });
          const inspection = await client.content.inspect({
            target: { root: commit.headCid, path: "/e2e-app" },
          });
          expect(inspection.node.kind).toBe("bundle");
          const appCid = inspection.cid;

          // 3. Approve appCid with hot device key
          const preVerdict = await client.trust.evaluate({
            appCid,
            deviceId: hostInfo.deviceId,
          });
          expect(preVerdict.trusted).toBe(false);

          const decisionJws = signCompactJws(
            hotDevice,
            "ipab-decision-v1+jws",
            {
              root: coldRoot.keyId,
              epoch: preVerdict.epoch,
              appCid,
              deviceId: null,
              action: "approve",
              counter: "1",
              barrier: preVerdict.barrier,
            },
          );
          const applied = await client.trust.apply({ decision: decisionJws });
          expect(applied.changed).toBe(true);

          const postVerdict = await client.trust.evaluate({
            appCid,
            deviceId: hostInfo.deviceId,
          });
          expect(postVerdict.trusted).toBe(true);

          // 4. Start session and subscribe to SSE events from the start cursor
          const expectedArgv = ["--mode", "e2e", "hello 世界", ""];
          const started = await client.session.start({
            appCid,
            argv: expectedArgv,
          });
          const { sessionId } = started.process;
          expect(started.process.argv).toEqual(expectedArgv);

          const messageEvents: string[] = [];
          const stateEvents: Process[] = [];
          const messageWaiters: Array<() => void> = [];
          const stateWaiters: Array<() => void> = [];

          sseLoop = (async () => {
            for await (const ev of client.subscribeEvents({
              topics: ["session.*"],
              sessions: [sessionId],
              lastEventId: started.cursor,
              signal: sseAbort.signal,
            })) {
              if (ev.event === "session.message") {
                messageEvents.push(unb64(ev.data.payload.data));
                for (const wake of messageWaiters.splice(0)) wake();
              } else if (ev.event === "session.stateChanged") {
                stateEvents.push(ev.data);
                for (const wake of stateWaiters.splice(0)) wake();
              }
            }
          })();

          const waitForMessage = async (
            predicate: (msg: string) => boolean,
            timeoutMs = 5_000,
          ): Promise<string> => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              const found = messageEvents.find(predicate);
              if (found !== undefined) return found;
              await Promise.race([
                new Promise<void>((r) => messageWaiters.push(r)),
                new Promise<void>((r) => setTimeout(r, 50)),
              ]);
            }
            throw new Error(
              `Timed out waiting for SSE session.message; saw: ${JSON.stringify(messageEvents)}`,
            );
          };

          const waitForExited = async (timeoutMs = 5_000): Promise<Process> => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              const found = stateEvents.find((p) => p.state.kind === "exited");
              if (found !== undefined) return found;
              await Promise.race([
                new Promise<void>((r) => stateWaiters.push(r)),
                new Promise<void>((r) => setTimeout(r, 50)),
              ]);
            }
            throw new Error("Timed out waiting for exited state event");
          };

          // 5. Readiness request: verifies IPAB_KERNEL_ENDPOINT + kernel.ping + kernel.inspect + argv
          const readyResp = await client.session.request({
            sessionId,
            payload: { data: b64("ready") },
            timeoutMilliseconds: 10_000,
          });
          expect(unb64(readyResp.data)).toBe("ready-ok");

          const readyMsgRaw = await waitForMessage((m) =>
            m.includes('"ready-report"'),
          );
          expect(readyMsgRaw).not.toContain(client.endpoint);
          expect(JSON.parse(readyMsgRaw)).toEqual({
            kind: "ready-report",
            deviceId: hostInfo.deviceId,
            abiVersion: hostInfo.abiVersion,
            argv: expectedArgv,
          });

          // 6. Concurrent out-of-order requests A & B + notify releasing A
          const reqAPromise = client.session.request({
            sessionId,
            payload: { data: b64("hold-A") },
            timeoutMilliseconds: 10_000,
          });
          await waitForMessage((m) => m.includes('"a-held"'));

          const respB = await client.session.request({
            sessionId,
            payload: { data: b64("req-B") },
            timeoutMilliseconds: 5_000,
          });
          expect(unb64(respB.data)).toBe("reply-B-distinct");

          await client.session.notify({
            sessionId,
            payload: { data: b64("release-A") },
          });
          await waitForMessage((m) => m.includes('"notify-received"'));

          const respA = await reqAPromise;
          expect(unb64(respA.data)).toBe("reply-A-distinct");

          // 7. Graceful session.stop timed through observed exited state
          const stopStart = Date.now();
          await client.session.stop({ sessionId });
          const exitedProc = await waitForExited(5_000);
          const stopElapsedMs = Date.now() - stopStart;

          expect(stopElapsedMs).toBeLessThan(5_000);
          expect(exitedProc.state.kind).toBe("exited");
          if (exitedProc.state.kind === "exited") {
            expect(exitedProc.state.exit).toEqual({ kind: "code", code: 0 });
          }
          // The terminal state follows all app messages on the same SSE stream.
          expect(messageEvents).toEqual([
            readyMsgRaw,
            JSON.stringify({ kind: "a-held" }),
            JSON.stringify({ kind: "notify-received" }),
          ]);

          // Verify single cleanup marker on stderr via session.readLogs
          const logs = await client.session.readLogs({
            sessionId,
            offset: null,
            limit: 65_536,
          });
          const stderrText = unb64(logs.data);
          const markers = stderrText.match(/e2e-cleanup-marker/g) ?? [];
          expect(markers).toHaveLength(1);
        } finally {
          sseAbort.abort();
          if (sseLoop) {
            await sseLoop.catch(() => {});
          }
          if (daemon.exitCode === null && daemon.signalCode === null) {
            daemon.kill("SIGTERM");
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                if (daemon.exitCode === null && daemon.signalCode === null) {
                  daemon.kill("SIGKILL");
                }
                resolve();
              }, 3_000);
              daemon.once("exit", () => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
          await rm(workRoot, { recursive: true, force: true }).catch(() => {});
          if (
            daemonStderr.length > 0 &&
            daemon.exitCode &&
            daemon.exitCode !== 0
          ) {
            // Surface daemon stderr only on unexpected non-zero daemon exit
            console.error(daemonStderr.join(""));
          }
        }
      },
    );
  },
);
