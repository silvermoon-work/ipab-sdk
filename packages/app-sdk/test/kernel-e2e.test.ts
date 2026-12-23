import { spawn, spawnSync } from "node:child_process";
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
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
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
  "Mandatory Real-Kernel Acceptance Gate (@ipab/app-sdk)",
  { tags: ["release-e2e"] },
  () => {
    it("exits cleanly on stop even if the parent keeps stdin open", async () => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { runKernelApp } from "@ipab/app-sdk";
         await runKernelApp({ request: (_, p) => p, stop() { console.error("cleanup"); } });`,
        ],
        {
          cwd: packageRoot,
          env: { IPAB_KERNEL_ENDPOINT: "http://127.0.0.1:1" },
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
      "runs a real authorized .mjs app bundle importing @ipab/app-sdk against a live ipab-kernel daemon",
      { timeout: 60_000 },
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
          expect(hostInfo.implementation.version).toBe("0.3.1-rc.0");

          const kernelRoot = dirname(
            dirname(fileURLToPath(import.meta.resolve("@ipab/kernel"))),
          );
          const clientRoot = dirname(
            dirname(fileURLToPath(import.meta.resolve("@ipab/kernel-client"))),
          );
          const installedKernelPkg = JSON.parse(
            await readFile(join(kernelRoot, "package.json"), "utf8"),
          ) as { version?: string };
          const installedClientPkg = JSON.parse(
            await readFile(join(clientRoot, "package.json"), "utf8"),
          ) as { version?: string };
          expect(installedKernelPkg.version).toBe("0.3.1-rc.0");
          expect(installedClientPkg.version).toBe("0.3.0");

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

          // 2. Materialize a self-contained .mjs App Bundle importing built @ipab/app-sdk
          const kernelClientEntryPath = fileURLToPath(
            import.meta.resolve("@ipab/kernel-client"),
          );
          const kernelClientRoot = dirname(dirname(kernelClientEntryPath));
          const kernelClientPkgPath = join(kernelClientRoot, "package.json");
          const appProtocolEntryPath = fileURLToPath(
            import.meta.resolve("@ipab/app-protocol"),
          );
          const appProtocolRoot = dirname(dirname(appProtocolEntryPath));
          const appProtocolPkgPath = join(appProtocolRoot, "package.json");

          const entryMjs = `import { runKernelApp } from "@ipab/app-sdk";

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
                  "description: Real-kernel acceptance fixture for @ipab/app-sdk",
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
              join(packageRoot, "dist"),
              "/e2e-app/node_modules/@ipab/app-sdk/dist",
            )),
            {
              bundlePath:
                "/e2e-app/node_modules/@ipab/app-protocol/package.json",
              content: await readFile(appProtocolPkgPath),
            },
            ...(await collectJsFiles(
              join(appProtocolRoot, "dist"),
              "/e2e-app/node_modules/@ipab/app-protocol/dist",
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

    it(
      "SDK-B01-02: packed @ipab/app-sdk artifact typechecks in an isolated external consumer with traceResolution and tampered-declaration negative control",
      { timeout: 30_000 },
      async () => {
        // Isolated system temp dir completely outside the ipab-sdk workspace
        const workRoot = await realpath(
          await mkdtemp(join(tmpdir(), "ipab-sdk-b01-02-")),
        );
        const tarballPath = join(workRoot, "app-sdk.tgz");
        const consumerDir = join(workRoot, "consumer");
        const sdkDest = join(consumerDir, "node_modules", "@ipab", "app-sdk");
        const clientDest = join(
          consumerDir,
          "node_modules",
          "@ipab",
          "kernel-client",
        );
        const protocolDest = join(
          consumerDir,
          "node_modules",
          "@ipab",
          "app-protocol",
        );

        await mkdir(sdkDest, { recursive: true });
        await mkdir(dirname(clientDest), { recursive: true });

        try {
          await writeFile(
            join(consumerDir, "package.json"),
            JSON.stringify(
              {
                name: "isolated-b01-02-consumer",
                private: true,
                type: "module",
              },
              null,
              2,
            ),
            "utf8",
          );

          const req = createRequire(resolve(packageRoot, "package.json"));
          const pnpmExec = process.env.npm_execpath;
          const packResult =
            pnpmExec && !/\.[cm]?js$/i.test(pnpmExec)
              ? spawnSync(pnpmExec, ["pack", "--out", tarballPath], {
                  cwd: packageRoot,
                  encoding: "utf8",
                })
              : pnpmExec
                ? spawnSync(
                    process.execPath,
                    [pnpmExec, "pack", "--out", tarballPath],
                    {
                      cwd: packageRoot,
                      encoding: "utf8",
                    },
                  )
                : spawnSync("pnpm", ["pack", "--out", tarballPath], {
                    cwd: packageRoot,
                    encoding: "utf8",
                    shell: process.platform === "win32",
                  });
          expect(packResult.status).toBe(0);

          const tarResult = spawnSync(
            "tar",
            ["-xzf", tarballPath, "--strip-components=1", "-C", sdkDest],
            { encoding: "utf8" },
          );
          expect(tarResult.status).toBe(0);

          const packedPkg = JSON.parse(
            await readFile(join(sdkDest, "package.json"), "utf8"),
          ) as {
            dependencies?: Record<string, string>;
            optionalDependencies?: Record<string, string>;
            peerDependencies?: Record<string, string>;
          };
          expect(packedPkg.dependencies?.["@ipab/app-protocol"]).toBe(
            "0.3.0-rc.0",
          );
          expect(packedPkg.dependencies?.["@ipab/kernel-client"]).toBe("0.3.0");
          expect(Object.keys(packedPkg.optionalDependencies ?? {})).toEqual([]);
          expect(Object.keys(packedPkg.peerDependencies ?? {})).toEqual([]);

          const clientPkgRoot = dirname(
            dirname(fileURLToPath(import.meta.resolve("@ipab/kernel-client"))),
          );
          const protocolPkgRoot = dirname(
            req.resolve("@ipab/app-protocol/package.json"),
          );
          const typesNodeRoot = dirname(
            req.resolve("@types/node/package.json"),
          );
          const typesNodeDest = join(
            consumerDir,
            "node_modules",
            "@types",
            "node",
          );
          const typesNodeReq = createRequire(
            join(typesNodeRoot, "package.json"),
          );
          const undiciTypesRoot = dirname(
            typesNodeReq.resolve("undici-types/package.json"),
          );
          const undiciTypesDest = join(
            consumerDir,
            "node_modules",
            "undici-types",
          );
          await mkdir(dirname(typesNodeDest), { recursive: true });
          await cp(clientPkgRoot, clientDest, {
            recursive: true,
            dereference: true,
          });
          await cp(protocolPkgRoot, protocolDest, {
            recursive: true,
            dereference: true,
          });
          await cp(typesNodeRoot, typesNodeDest, {
            recursive: true,
            dereference: true,
          });
          await cp(undiciTypesRoot, undiciTypesDest, {
            recursive: true,
            dereference: true,
          });

          const tscBin = req.resolve("typescript/bin/tsc");

          await writeFile(
            join(consumerDir, "tsconfig.json"),
            JSON.stringify(
              {
                compilerOptions: {
                  target: "ES2023",
                  module: "NodeNext",
                  moduleResolution: "NodeNext",
                  types: ["node"],
                  strict: true,
                  noEmit: true,
                  skipLibCheck: false,
                },
                include: ["consumer.ts"],
              },
              null,
              2,
            ),
            "utf8",
          );

          await writeFile(
            join(consumerDir, "consumer.ts"),
            `import { runKernelApp, type KernelApp } from "@ipab/app-sdk";

const app: KernelApp = {
  async request(ctx, payload) {
    const started = await ctx.client.session.start({ appCid: "cid", argv: [] });
    const sessionId: string = started.process.sessionId;
    await ctx.client.session.notify({ sessionId, payload });
    const reply = await ctx.client.session.request({
      sessionId,
      payload,
      timeoutMilliseconds: 5_000,
    });
    await ctx.client.session.stop({ sessionId });

    for await (const ev of ctx.client.subscribeEvents({
      topics: ["trust.changed"],
      sessions: [sessionId],
      signal: ctx.signal,
    })) {
      if (ev.event === "trust.changed") {
        const revision: string = ev.data.revision;
        const epoch: string = ev.data.epoch;
        const generation: string = ev.data.generation;
        void [revision, epoch, generation];
        // @ts-expect-error trust.changed must not expose deviceId
        void ev.data.deviceId;
        // @ts-expect-error trust.changed must not expose appCid
        void ev.data.appCid;
      }
    }
    return reply;
  },
};

export function boot(): Promise<void> {
  return runKernelApp(app);
}
`,
            "utf8",
          );

          const positiveCheck = spawnSync(
            process.execPath,
            [
              tscBin,
              "--noEmit",
              "--traceResolution",
              "--project",
              join(consumerDir, "tsconfig.json"),
            ],
            { cwd: consumerDir, encoding: "utf8" },
          );
          expect(
            positiveCheck.status,
            positiveCheck.stderr || positiveCheck.stdout,
          ).toBe(0);

          // Verify --traceResolution resolved @ipab/app-sdk, @ipab/app-protocol, and @ipab/kernel-client
          // strictly inside the extracted temp consumer directory, never the workspace dist/
          const norm = (p: string) => p.replaceAll("\\", "/").toLowerCase();
          const trace = norm(positiveCheck.stdout);
          const expectedSdkDts = norm(join(sdkDest, "dist", "index.d.ts"));
          const expectedProtocolDts = norm(
            join(protocolDest, "dist", "index.d.ts"),
          );
          const expectedClientDts = norm(
            join(clientDest, "dist", "index.d.ts"),
          );
          const workspaceRootNorm = norm(packageRoot);
          expect(trace).toContain(expectedSdkDts);
          expect(trace).toContain(expectedProtocolDts);
          expect(trace).toContain(expectedClientDts);
          expect(trace).not.toContain(workspaceRootNorm);

          // Standalone negative file must fail typecheck (proving ev.data is not any)
          await writeFile(
            join(consumerDir, "tsconfig.negative.json"),
            JSON.stringify(
              {
                compilerOptions: {
                  target: "ES2023",
                  module: "NodeNext",
                  moduleResolution: "NodeNext",
                  types: ["node"],
                  strict: true,
                  noEmit: true,
                  skipLibCheck: false,
                },
                include: ["negative.ts"],
              },
              null,
              2,
            ),
            "utf8",
          );
          await writeFile(
            join(consumerDir, "negative.ts"),
            `import type { KernelAppContext } from "@ipab/app-sdk";

export async function bad(ctx: KernelAppContext): Promise<void> {
  for await (const ev of ctx.client.subscribeEvents({
    topics: ["trust.changed"],
    sessions: [],
  })) {
    if (ev.event === "trust.changed") {
      const leaked: string = ev.data.deviceId;
      void leaked;
    }
  }
}
`,
            "utf8",
          );
          const negativeCheck = spawnSync(
            process.execPath,
            [
              tscBin,
              "--noEmit",
              "--project",
              join(consumerDir, "tsconfig.negative.json"),
            ],
            { cwd: consumerDir, encoding: "utf8" },
          );
          expect(negativeCheck.status).not.toBe(0);
          expect(negativeCheck.stdout + negativeCheck.stderr).toMatch(
            /deviceId/,
          );

          // Falsifiability control: tamper with extracted tarball declaration and verify consumer.ts fails
          const runnerDtsPath = join(sdkDest, "dist", "kernel", "runner.d.ts");
          const originalRunnerDts = await readFile(runnerDtsPath, "utf8");
          expect(originalRunnerDts).toContain("readonly client: KernelClient;");
          await writeFile(
            runnerDtsPath,
            originalRunnerDts.replace(
              "readonly client: KernelClient;",
              "readonly client: never;",
            ),
            "utf8",
          );
          const tamperedCheck = spawnSync(
            process.execPath,
            [
              tscBin,
              "--noEmit",
              "--project",
              join(consumerDir, "tsconfig.json"),
            ],
            { cwd: consumerDir, encoding: "utf8" },
          );
          expect(tamperedCheck.status).not.toBe(0);
        } finally {
          await rm(workRoot, { recursive: true, force: true }).catch(() => {});
        }
      },
    );

    it(
      "SDK-B01-03: delivers real trust.changed SSE frames to @ipab/app-sdk ctx.client across * and trust.changed (with sessions filter) with exact counts and 3-string schema",
      { timeout: 90_000 },
      async () => {
        const runId = randomUUID().slice(0, 8);
        const workRoot = join(
          packageRoot,
          ".test-work",
          `kernel-trust-sse-${runId}`,
        );
        const stateDir = join(workRoot, "state");
        const trustDir = join(workRoot, "trust-root");
        const rootJwkPath = join(trustDir, "root.jwk");

        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        await mkdir(trustDir, { recursive: true, mode: 0o700 });

        const coldRoot = generateEd25519Identity();
        const hotDevice = generateEd25519Identity();
        const extraDevice = generateEd25519Identity();
        await writeFile(
          rootJwkPath,
          JSON.stringify(coldRoot.publicJwk),
          "utf8",
        );
        await chmod(rootJwkPath, 0o400);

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
          { stdio: ["ignore", "pipe", "pipe"] },
        );

        try {
          const client = new KernelClient({ stateDir });
          await waitForDaemonReady(client, 10_000);

          const hostInfo = await client.kernel.inspect();
          expect(hostInfo.implementation.version).toBe("0.3.1-rc.0");

          const roster1Jws = signCompactJws(coldRoot, "ipab-roster-v1+jws", {
            root: coldRoot.keyId,
            generation: "1",
            epoch: "1",
            members: [
              { deviceId: hostInfo.deviceId, key: hotDevice.publicJwk },
            ],
          });
          await client.trust.install({ roster: roster1Jws });

          const kernelClientEntryPath = fileURLToPath(
            import.meta.resolve("@ipab/kernel-client"),
          );
          const kernelClientRoot = dirname(dirname(kernelClientEntryPath));
          const kernelClientPkgPath = join(kernelClientRoot, "package.json");
          const appProtocolEntryPath = fileURLToPath(
            import.meta.resolve("@ipab/app-protocol"),
          );
          const appProtocolRoot = dirname(dirname(appProtocolEntryPath));
          const appProtocolPkgPath = join(appProtocolRoot, "package.json");

          const entryMjs = `import { runKernelApp } from "@ipab/app-sdk";

const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
const unb64 = (s) => Buffer.from(s, "base64url").toString("utf8");

const wildcardEvents = [];
const topicFilteredEvents = [];
const wildcardCheckpoints = [];
const topicFilteredCheckpoints = [];
const wildcardHeadChanges = [];
const subErrors = [];
const subAbort = new AbortController();

function startSub(targetEvents, targetCheckpoints, targetHeads, options) {
  let resolveInitialCheckpoint;
  const initialCheckpoint = new Promise((resolve) => {
    resolveInitialCheckpoint = resolve;
  });
  let sawInitialCheckpoint = false;

  void (async () => {
    try {
      for await (const ev of options.client.subscribeEvents(options.params)) {
        if (ev.event === "events.checkpoint") {
          targetCheckpoints.push(ev.id);
          if (!sawInitialCheckpoint) {
            sawInitialCheckpoint = true;
            resolveInitialCheckpoint(ev.id);
          }
        } else if (ev.event === "trust.changed") {
          targetEvents.push({
            id: ev.id,
            keys: Object.keys(ev.data).sort(),
            data: ev.data,
          });
        } else if (ev.event === "content.headChanged" && targetHeads) {
          targetHeads.push({ id: ev.id, headCid: ev.data.headCid });
        }
      }
    } catch (err) {
      if (!subAbort.signal.aborted) {
        subErrors.push(String(err));
      }
    }
  })();

  return initialCheckpoint;
}

await runKernelApp({
  async request(ctx, payload) {
    const req = JSON.parse(unb64(payload.data));
    if (req.cmd === "start-subs") {
      const wildcardInitialCheckpoint = await startSub(
        wildcardEvents,
        wildcardCheckpoints,
        wildcardHeadChanges,
        {
          client: ctx.client,
          params: {
            topics: ["*"],
            sessions: ["*"],
            lastEventId: req.cursor,
            signal: subAbort.signal,
          },
        },
      );
      const topicFilteredInitialCheckpoint = await startSub(
        topicFilteredEvents,
        topicFilteredCheckpoints,
        null,
        {
          client: ctx.client,
          params: {
            topics: ["trust.changed"],
            sessions: [req.sessionId],
            lastEventId: req.cursor,
            signal: subAbort.signal,
          },
        },
      );
      return {
        data: b64(
          JSON.stringify({
            started: true,
            wildcardInitialCheckpoint,
            topicFilteredInitialCheckpoint,
          }),
        ),
      };
    }
    if (req.cmd === "snapshot") {
      return {
        data: b64(
          JSON.stringify({
            wildcardEvents,
            topicFilteredEvents,
            wildcardCheckpoints,
            topicFilteredCheckpoints,
            wildcardHeadChanges,
            subErrors,
          }),
        ),
      };
    }
    return { data: b64("{}") };
  },
  stop() {
    subAbort.abort();
  },
});
`;

          const bundleFiles: Array<{ bundlePath: string; content: Buffer }> = [
            {
              bundlePath: "/trust-app/.bundle.yaml",
              content: Buffer.from(
                [
                  "title: Trust SSE E2E App",
                  "description: Real trust.changed SSE consumer for SDK-B01-03",
                  "entry: entry.mjs",
                  "type: type.yaml",
                  "preview: preview.json",
                  "",
                ].join("\n"),
                "utf8",
              ),
            },
            {
              bundlePath: "/trust-app/type.yaml",
              content: Buffer.from("contentType: application/json\n", "utf8"),
            },
            {
              bundlePath: "/trust-app/preview.json",
              content: Buffer.from(
                JSON.stringify({ title: "Trust SSE E2E App" }),
                "utf8",
              ),
            },
            {
              bundlePath: "/trust-app/entry.mjs",
              content: Buffer.from(entryMjs, "utf8"),
            },
            {
              bundlePath: "/trust-app/node_modules/@ipab/app-sdk/package.json",
              content: await readFile(join(packageRoot, "package.json")),
            },
            ...(await collectJsFiles(
              join(packageRoot, "dist"),
              "/trust-app/node_modules/@ipab/app-sdk/dist",
            )),
            {
              bundlePath:
                "/trust-app/node_modules/@ipab/app-protocol/package.json",
              content: await readFile(appProtocolPkgPath),
            },
            ...(await collectJsFiles(
              join(appProtocolRoot, "dist"),
              "/trust-app/node_modules/@ipab/app-protocol/dist",
            )),
            {
              bundlePath:
                "/trust-app/node_modules/@ipab/kernel-client/package.json",
              content: await readFile(kernelClientPkgPath),
            },
            ...(await collectJsFiles(
              join(kernelClientRoot, "dist"),
              "/trust-app/node_modules/@ipab/kernel-client/dist",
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
          // Also upload a separate target file to get a valid distinct CID for approve/revoke mutations
          const targetReceipt = await client.uploadFile(
            Buffer.from("trust-target-payload", "utf8"),
          );
          const targetCid = targetReceipt.cid;

          const commit = await client.content.commit({
            expectedHead: hostInfo.headCid,
            changes,
          });
          const inspection = await client.content.inspect({
            target: { root: commit.headCid, path: "/trust-app" },
          });
          const appCid = inspection.cid;

          const appVerdict = await client.trust.evaluate({
            appCid,
            deviceId: hostInfo.deviceId,
          });
          await client.trust.apply({
            decision: signCompactJws(hotDevice, "ipab-decision-v1+jws", {
              root: coldRoot.keyId,
              epoch: appVerdict.epoch,
              appCid,
              deviceId: null,
              action: "approve",
              counter: "1",
              barrier: appVerdict.barrier,
            }),
          });

          const started = await client.session.start({ appCid, argv: [] });
          const { sessionId } = started.process;

          // Capture baseline cursor and trust revision BEFORE mutations
          const baseline = await client.kernel.inspect();
          const initialEvidence = await client.trust.list({
            appCid: targetCid,
            deviceId: null,
            after: null,
            limit: 1,
          });
          const baselineRev = BigInt(initialEvidence.revision);
          const initialEval = await client.trust.evaluate({
            appCid: targetCid,
            deviceId: hostInfo.deviceId,
          });

          // Wait until BOTH subscriptions receive their initial events.checkpoint BEFORE any mutation
          const startResp = await client.session.request({
            sessionId,
            payload: {
              data: b64(
                JSON.stringify({
                  cmd: "start-subs",
                  cursor: baseline.cursor,
                  sessionId,
                }),
              ),
            },
            timeoutMilliseconds: 10_000,
          });
          const startInfo = JSON.parse(unb64(startResp.data)) as {
            started: boolean;
            wildcardInitialCheckpoint: string;
            topicFilteredInitialCheckpoint: string;
          };
          expect(startInfo.started).toBe(true);
          expect(startInfo.wildcardInitialCheckpoint).toMatch(/\S+/);
          expect(startInfo.topicFilteredInitialCheckpoint).toMatch(/\S+/);

          // Mutation 1: fresh approve of targetCid -> +1 frame
          const approve1Jws = signCompactJws(
            hotDevice,
            "ipab-decision-v1+jws",
            {
              root: coldRoot.keyId,
              epoch: initialEval.epoch,
              appCid: targetCid,
              deviceId: null,
              action: "approve",
              counter: "1",
              barrier: initialEval.barrier,
            },
          );
          const m1 = await client.trust.apply({ decision: approve1Jws });
          expect(m1.changed).toBe(true);

          // Control A: idempotent re-apply -> 0 frames
          const idem1 = await client.trust.apply({ decision: approve1Jws });
          expect(idem1.changed).toBe(false);

          // Control B: invalid signature -> error, 0 frames
          const badSigJws = `${approve1Jws.slice(0, -4)}AAAA`;
          await expect(
            client.trust.apply({ decision: badSigJws }),
          ).rejects.toThrow();

          // Mutation 2: fresh revoke of targetCid -> +1 frame
          const revoke1Jws = signCompactJws(hotDevice, "ipab-decision-v1+jws", {
            root: coldRoot.keyId,
            epoch: initialEval.epoch,
            appCid: targetCid,
            deviceId: null,
            action: "revoke",
            counter: "2",
          });
          const m2 = await client.trust.apply({ decision: revoke1Jws });
          expect(m2.changed).toBe(true);

          // Mutation 3: substantive Roster change (generation 2, add member) -> +1 frame
          const roster2Members = [
            { deviceId: hostInfo.deviceId, key: hotDevice.publicJwk },
            {
              deviceId: randomUUID(),
              key: extraDevice.publicJwk,
            },
          ].sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1));
          const roster2Jws = signCompactJws(coldRoot, "ipab-roster-v1+jws", {
            root: coldRoot.keyId,
            generation: "2",
            epoch: "1",
            members: roster2Members,
          });
          const m3 = await client.trust.install({ roster: roster2Jws });
          expect(m3.generation).toBe("2");

          // Control C: idempotent re-install of generation 2 roster -> 0 frames
          await client.trust.install({ roster: roster2Jws });

          // Mutation 4 (Trust business fence): fresh approve of targetCid counter 3 -> +1 frame
          const fenceJws = signCompactJws(hotDevice, "ipab-decision-v1+jws", {
            root: coldRoot.keyId,
            epoch: initialEval.epoch,
            appCid: targetCid,
            deviceId: null,
            action: "approve",
            counter: "3",
            barrier: initialEval.barrier,
          });
          const m4 = await client.trust.apply({ decision: fenceJws });
          expect(m4.changed).toBe(true);

          // Trailing content.headChanged fence to close the counting window on wildcard stream
          const fenceFile = await client.uploadFile(
            Buffer.from("sse-window-fence", "utf8"),
          );
          const fenceCommit = await client.content.commit({
            expectedHead: commit.headCid,
            changes: [
              {
                kind: "bind",
                path: "/trust-sse-fence.txt",
                cid: fenceFile.cid,
                expect: { kind: "absent" },
              },
            ],
          });

          // Poll app snapshot until BOTH subscriptions receive a periodic events.checkpoint
          // whose cursor sequence is >= the post-fence cursor (covering the 15s checkpoint interval)
          const parseCursor = (
            cursor: string,
          ): { boot: string; seq: bigint } => {
            const sep = cursor.lastIndexOf(":");
            if (sep <= 0 || sep === cursor.length - 1) {
              throw new Error(`Unexpected cursor format: ${cursor}`);
            }
            return {
              boot: cursor.slice(0, sep),
              seq: BigInt(cursor.slice(sep + 1)),
            };
          };
          const postFenceCursor = parseCursor(fenceCommit.cursor);
          const reachedPostFenceCheckpoint = (
            checkpoints: readonly string[],
          ): boolean =>
            checkpoints.some((c) => {
              const parsed = parseCursor(c);
              return (
                parsed.boot === postFenceCursor.boot &&
                parsed.seq >= postFenceCursor.seq
              );
            });

          interface ObservedTrustFrame {
            id: string;
            keys: string[];
            data: { revision: string; epoch: string; generation: string };
          }
          interface SnapshotResult {
            wildcardEvents: ObservedTrustFrame[];
            topicFilteredEvents: ObservedTrustFrame[];
            wildcardCheckpoints: string[];
            topicFilteredCheckpoints: string[];
            wildcardHeadChanges: Array<{ id: string; headCid: string }>;
            subErrors: string[];
          }

          let snap: SnapshotResult = {
            wildcardEvents: [],
            topicFilteredEvents: [],
            wildcardCheckpoints: [],
            topicFilteredCheckpoints: [],
            wildcardHeadChanges: [],
            subErrors: [],
          };
          const deadline = Date.now() + 25_000;
          while (Date.now() < deadline) {
            const resp = await client.session.request({
              sessionId,
              payload: { data: b64(JSON.stringify({ cmd: "snapshot" })) },
              timeoutMilliseconds: 5_000,
            });
            snap = JSON.parse(unb64(resp.data)) as SnapshotResult;
            if (
              snap.subErrors.length > 0 ||
              (reachedPostFenceCheckpoint(snap.wildcardCheckpoints) &&
                reachedPostFenceCheckpoint(snap.topicFilteredCheckpoints))
            ) {
              break;
            }
            await new Promise((r) => setTimeout(r, 150));
          }

          expect(snap.subErrors).toEqual([]);
          expect(reachedPostFenceCheckpoint(snap.wildcardCheckpoints)).toBe(
            true,
          );
          expect(
            reachedPostFenceCheckpoint(snap.topicFilteredCheckpoints),
          ).toBe(true);
          expect(
            snap.wildcardHeadChanges.some(
              (h) => h.headCid === fenceCommit.headCid,
            ),
          ).toBe(true);
          expect(snap.wildcardEvents).toHaveLength(4);
          expect(snap.topicFilteredEvents).toHaveLength(4);

          // Raw event IDs across * and trust.changed (with sessions filter) must match identically
          const wildcardIds = snap.wildcardEvents.map((e) => e.id);
          const filteredIds = snap.topicFilteredEvents.map((e) => e.id);
          expect(wildcardIds).toEqual(filteredIds);
          expect(new Set(wildcardIds).size).toBe(4);

          const u64Pattern = /^(0|[1-9][0-9]*)$/;
          const expectedPayloads = [
            {
              revision: String(baselineRev + 1n),
              epoch: "1",
              generation: "1",
            },
            {
              revision: String(baselineRev + 2n),
              epoch: "1",
              generation: "1",
            },
            {
              revision: String(baselineRev + 3n),
              epoch: "1",
              generation: "2",
            },
            {
              revision: String(baselineRev + 4n),
              epoch: "1",
              generation: "2",
            },
          ];
          for (const frames of [
            snap.wildcardEvents,
            snap.topicFilteredEvents,
          ]) {
            for (let i = 0; i < expectedPayloads.length; i++) {
              const frame = frames[i];
              expect(frame?.keys).toEqual(["epoch", "generation", "revision"]);
              expect(frame?.data.revision).toMatch(u64Pattern);
              expect(frame?.data.epoch).toMatch(u64Pattern);
              expect(frame?.data.generation).toMatch(u64Pattern);
              expect(frame?.data).toEqual(expectedPayloads[i]);
            }
          }

          await client.session.stop({ sessionId });
        } finally {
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
        }
      },
    );

    it(
      "SDK-B02-07: exits autonomously under real OS stdout pipe backpressure with full inventory and raw byte verification",
      { timeout: 10_000 },
      async () => {
        const runId = randomUUID().slice(0, 8);
        const workRoot = join(packageRoot, ".test-work", `b02-07-${runId}`);
        await mkdir(workRoot, { recursive: true });
        const obsPath = join(workRoot, "obs.jsonl");
        const postFailureMarker = b64("post-failure-must-not-appear");
        const responseMarker = b64("response-must-not-appear");

        try {
          const child = spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `import { writeFileSync } from "node:fs";
import { runKernelApp } from "@ipab/app-sdk";
const obsPath = process.env.OBS_PATH;
const obs = [];
const log = (entry) => obs.push({ ...entry, at: performance.now() });
const flushObs = () => writeFileSync(obsPath, obs.map((e) => JSON.stringify(e)).join("\\n") + "\\n", "utf8");
const chunk = Buffer.alloc(48_000, 0x41).toString("base64url");
await runKernelApp({
  async request(ctx) {
    for (let seq = 0; seq < 200; seq++) {
      log({ type: "accepted", seq });
      try {
        await ctx.emit({ data: chunk });
        log({ type: "fulfilled", seq });
      } catch (err) {
        log({ type: "rejected", seq, message: err instanceof Error ? err.message : String(err) });
        break;
      }
    }
    try {
      await ctx.emit({ data: process.env.POST_FAILURE_MARKER });
    } catch (err) {
      log({ type: "post-failure-rejected", message: err instanceof Error ? err.message : String(err) });
    }
    return { data: process.env.RESPONSE_MARKER };
  },
  async stop() {
    log({ type: "cleanup-start" });
    process.stderr.write("b02-07-cleanup-started\\n");
    await new Promise((r) => setTimeout(r, 150));
    log({ type: "cleanup-end" });
    flushObs();
  },
});`,
            ],
            {
              cwd: packageRoot,
              env: {
                IPAB_KERNEL_ENDPOINT: "unused",
                OBS_PATH: obsPath,
                POST_FAILURE_MARKER: postFailureMarker,
                RESPONSE_MARKER: responseMarker,
              },
              stdio: ["pipe", "pipe", "pipe"],
            },
          );

          // Pause stdout initially to trigger real OS pipe backpressure, keeping stdin open (no stop/EOF).
          child.stdout.pause();
          const stdoutChunks: Buffer[] = [];
          let stdoutResumed = false;

          let stderr = "";
          child.stderr.on("data", (buf: Buffer) => {
            stderr += buf.toString("utf8");
            // Resume reading stdout DURING cleanup to capture all actual output bytes
            // and verify resuming stdout does not revive the failed channel.
            if (!stdoutResumed && stderr.includes("b02-07-cleanup-started")) {
              stdoutResumed = true;
              child.stdout.on("data", (chunk: Buffer) => {
                stdoutChunks.push(Buffer.from(chunk));
              });
              child.stdout.resume();
            }
          });

          const startAt = performance.now();
          child.stdin.write(
            `${JSON.stringify({
              kind: "request",
              id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              payload: { data: "" },
            })}\n`,
          );

          const closePromise = once(child, "close");
          const [code, signal] = (await Promise.race([
            once(child, "exit"),
            new Promise<never>((_resolve, reject) => {
              setTimeout(() => {
                child.kill("SIGKILL");
                reject(
                  new Error(
                    `Child did not autonomously exit within 5.5s; stderr=${stderr}`,
                  ),
                );
              }, 5_500);
            }),
          ])) as [number | null, NodeJS.Signals | null];
          const elapsedMs = performance.now() - startAt;

          expect(stdoutResumed).toBe(true);
          await closePromise;

          expect(code).toBe(1);
          expect(signal).toBeNull();
          expect(elapsedMs).toBeGreaterThanOrEqual(900);
          expect(elapsedMs).toBeLessThanOrEqual(5_200);

          // Parse and reconcile independent structured observation inventory
          interface ObsEntry {
            type: string;
            seq?: number;
            message?: string;
            at: number;
          }
          const obsRaw = await readFile(obsPath, "utf8");
          const entries = obsRaw
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as ObsEntry);

          const accepted = entries.filter((e) => e.type === "accepted");
          const fulfilled = entries.filter((e) => e.type === "fulfilled");
          const rejected = entries.filter((e) => e.type === "rejected");
          const postFailure = entries.filter(
            (e) => e.type === "post-failure-rejected",
          );
          const cleanupStarts = entries.filter(
            (e) => e.type === "cleanup-start",
          );
          const cleanupEnds = entries.filter((e) => e.type === "cleanup-end");

          expect(accepted.length).toBeGreaterThanOrEqual(1);
          expect(rejected.length).toBeGreaterThanOrEqual(1);
          expect(fulfilled.length + rejected.length).toBe(accepted.length);
          const settledSeqs = new Set([
            ...fulfilled.map((e) => e.seq),
            ...rejected.map((e) => e.seq),
          ]);
          expect(settledSeqs.size).toBe(accepted.length);
          for (const r of rejected) {
            expect(r.message).toMatch(/timed out/i);
          }
          expect(postFailure).toHaveLength(1);
          expect(cleanupStarts).toHaveLength(1);
          expect(cleanupEnds).toHaveLength(1);
          // Every rejected write must settle within 100ms of failure, before cleanup finishes
          const cleanupStartAt = cleanupStarts[0]!.at;
          const cleanupEndAt = cleanupEnds[0]!.at;
          for (const r of rejected) {
            expect(r.at - cleanupStartAt).toBeLessThanOrEqual(100);
            expect(r.at).toBeLessThan(cleanupEndAt);
          }

          // Inspect actual stdout bytes captured when reading resumed during cleanup
          const rawStdout = Buffer.concat(stdoutChunks).toString("utf8");
          expect(rawStdout.length).toBeGreaterThan(0);
          expect(rawStdout).not.toContain(postFailureMarker);
          expect(rawStdout).not.toContain(responseMarker);

          // Every complete newline-terminated frame must be a valid message frame
          const completeLines = rawStdout.split("\n").slice(0, -1);
          expect(completeLines.length).toBeGreaterThanOrEqual(fulfilled.length);
          expect(completeLines.length).toBeLessThanOrEqual(accepted.length);
          for (const line of completeLines) {
            const parsed = JSON.parse(line) as { kind?: string };
            expect(parsed.kind).toBe("message");
          }
        } finally {
          await rm(workRoot, { recursive: true, force: true }).catch(() => {});
        }
      },
    );

    it(
      "B-02-2: enforces shared non-refreshable 4s shutdown budget (<=4100ms) with real OS child exit across full 2x3 matrix",
      { timeout: 60_000 },
      async () => {
        const childScript = `import { Writable } from "node:stream";
import { runKernelAppWithRuntime } from "./dist/kernel/runner.js";

const mode = process.env.STALL_MODE;
let suppressDrain = false;
class ChildStallWritable extends Writable {
  constructor() {
    super({ highWaterMark: 1 });
  }
  _write(_chunk, _enc, cb) {
    process.stderr.write("child-stalled:" + (performance.timeOrigin + performance.now()).toFixed(3) + "\\n");
    if (mode === "callback-hang") {
      return;
    }
    suppressDrain = true;
    queueMicrotask(() => cb());
  }
  emit(event, ...args) {
    if (event === "drain" && suppressDrain) return false;
    return super.emit(event, ...args);
  }
}

await runKernelAppWithRuntime(
  {
    async request(ctx) {
      await ctx.emit({ data: "c3RhbGw" }).catch(() => {
        process.stderr.write("child-write-rejected:" + (performance.timeOrigin + performance.now()).toFixed(3) + "\\n");
      });
      return { data: "" };
    },
    stop() {
      process.stderr.write("child-cleanup-started:" + (performance.timeOrigin + performance.now()).toFixed(3) + "\\n");
      return new Promise(() => {});
    },
  },
  {
    env: { IPAB_KERNEL_ENDPOINT: "unused" },
    argv: [],
    stdin: process.stdin,
    stdout: new ChildStallWritable(),
    stderr: process.stderr,
    setExitCode: (code) => {
      process.exitCode = code;
    },
    forceExit: (code) => {
      process.exit(code);
    },
  },
);`;

        type ChildStallMode = "callback-hang" | "drain-hang";
        type RaceOrder =
          "stop-eof-first" | "timeout-first" | "near-simultaneous";

        const runMatrixCase = async (
          mode: ChildStallMode,
          order: RaceOrder,
        ): Promise<void> => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", childScript],
            {
              cwd: packageRoot,
              env: { STALL_MODE: mode },
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          let stderr = "";
          let stalledObservedMono = 0;
          let stopSentMono = 0;
          let cleanupObservedMono = 0;
          let cleanupObservedEpoch = 0;
          let childCleanupEpoch = 0;
          let writeRejectedObservedMono = 0;
          let lateStopTimer: ReturnType<typeof setTimeout> | undefined;

          const cleanupObserved = new Promise<void>((resolve) => {
            child.stderr.on("data", (buf: Buffer) => {
              const observedMono = performance.now();
              const observedEpoch = performance.timeOrigin + observedMono;
              stderr += buf.toString("utf8");

              if (
                stalledObservedMono === 0 &&
                stderr.includes("child-stalled:")
              ) {
                stalledObservedMono = observedMono;
                if (order === "stop-eof-first") {
                  stopSentMono = performance.now();
                  child.stdin.write('{"kind":"stop"}\n{"kind":"stop"}\n');
                  child.stdin.end();
                } else if (order === "near-simultaneous") {
                  lateStopTimer = setTimeout(() => {
                    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
                      stopSentMono = performance.now();
                      child.stdin.write('{"kind":"stop"}\n');
                      child.stdin.end();
                    }
                  }, 1_000);
                }
              }

              if (
                writeRejectedObservedMono === 0 &&
                stderr.includes("child-write-rejected:")
              ) {
                writeRejectedObservedMono = observedMono;
              }

              if (cleanupObservedMono === 0) {
                const match = /child-cleanup-started:([0-9.]+)/.exec(stderr);
                if (match) {
                  cleanupObservedMono = observedMono;
                  cleanupObservedEpoch = observedEpoch;
                  childCleanupEpoch = Number(match[1]);
                  if (order === "timeout-first") {
                    lateStopTimer = setTimeout(() => {
                      if (
                        !child.stdin.destroyed &&
                        !child.stdin.writableEnded
                      ) {
                        stopSentMono = performance.now();
                        child.stdin.write('{"kind":"stop"}\n{"kind":"stop"}\n');
                        child.stdin.end();
                      }
                    }, 300);
                  }
                  resolve();
                }
              }
            });
          });

          const closePromise = once(child, "close");
          child.stdin.write(
            `${JSON.stringify({
              kind: "request",
              id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              payload: { data: "" },
            })}\n`,
          );

          await cleanupObserved;
          const [code, signal] = (await once(child, "exit")) as [
            number | null,
            NodeJS.Signals | null,
          ];
          const exitMono = performance.now();
          if (lateStopTimer !== undefined) {
            clearTimeout(lateStopTimer);
          }
          await closePromise;

          const clockSkewMs = Math.abs(
            cleanupObservedEpoch - childCleanupEpoch,
          );

          expect(code, `${mode}/${order} exit code`).toBe(1);
          expect(signal, `${mode}/${order} signal`).toBeNull();
          expect(
            clockSkewMs,
            `${mode}/${order} cross-process alignment error <= 10ms`,
          ).toBeLessThanOrEqual(10);
          expect(stalledObservedMono).toBeGreaterThan(0);
          expect(stopSentMono).toBeGreaterThan(0);
          expect(writeRejectedObservedMono).toBeGreaterThan(0);
          expect(stderr.match(/child-cleanup-started:/g) ?? []).toHaveLength(1);

          // Verify exact causal ordering and anchor the 4s budget to the FIRST trigger
          let anchorMono: number;
          if (order === "stop-eof-first") {
            // Cleanup must start immediately on stop, well before the 1s write deadline
            expect(cleanupObservedMono - stopSentMono).toBeLessThan(200);
            expect(writeRejectedObservedMono).toBeGreaterThan(
              cleanupObservedMono,
            );
            expect(
              writeRejectedObservedMono - stalledObservedMono,
            ).toBeGreaterThanOrEqual(950);
            expect(
              writeRejectedObservedMono - stalledObservedMono,
            ).toBeLessThanOrEqual(1_100);
            anchorMono = stopSentMono;
          } else if (order === "timeout-first") {
            // Write timeout (~1s from stall) and cleanup must strictly precede late stop/EOF
            expect(
              cleanupObservedMono - stalledObservedMono,
            ).toBeGreaterThanOrEqual(950);
            expect(
              cleanupObservedMono - stalledObservedMono,
            ).toBeLessThanOrEqual(1_100);
            expect(stopSentMono - cleanupObservedMono).toBeGreaterThanOrEqual(
              250,
            );
            expect(
              writeRejectedObservedMono - cleanupObservedMono,
            ).toBeLessThanOrEqual(100);
            expect(
              exitMono - stalledObservedMono,
              `${mode}/${order} total stall-to-exit <= 5200ms`,
            ).toBeLessThanOrEqual(5_200);
            anchorMono = cleanupObservedMono;
          } else {
            // Near-simultaneous: stop and 1s write timeout compete within the same deadline window
            expect(
              Math.abs(stopSentMono - cleanupObservedMono),
            ).toBeLessThanOrEqual(100);
            expect(
              cleanupObservedMono - stalledObservedMono,
            ).toBeGreaterThanOrEqual(950);
            expect(
              cleanupObservedMono - stalledObservedMono,
            ).toBeLessThanOrEqual(1_100);
            anchorMono = Math.min(stopSentMono, cleanupObservedMono);
          }

          const elapsedMs = exitMono - anchorMono;
          expect(
            elapsedMs,
            `${mode}/${order} elapsed >= 3950ms from first trigger`,
          ).toBeGreaterThanOrEqual(3_950);
          expect(
            elapsedMs,
            `${mode}/${order} elapsed <= 4100ms from first trigger`,
          ).toBeLessThanOrEqual(4_100);
        };

        for (const mode of ["callback-hang", "drain-hang"] as const) {
          for (const order of [
            "stop-eof-first",
            "timeout-first",
            "near-simultaneous",
          ] as const) {
            await runMatrixCase(mode, order);
          }
        }
      },
    );
  },
);
