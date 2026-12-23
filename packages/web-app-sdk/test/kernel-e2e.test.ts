import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import { build as esbuild } from "esbuild";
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
  const publicJwk: PublicJwk = { kty: "OKP", crv: "Ed25519", x: rawJwk.x };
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

function b64Json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function unb64Json(data: string): unknown {
  return JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as unknown;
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

async function bundleEntryMjs(source: string): Promise<Buffer> {
  const built = await esbuild({
    stdin: {
      contents: source,
      resolveDir: packageRoot,
      sourcefile: "entry.mjs",
      loader: "js",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  });
  const first = built.outputFiles[0];
  if (!first) {
    throw new Error("esbuild produced no output");
  }
  return Buffer.from(first.contents);
}

async function assertPortReleased(port: number): Promise<void> {
  const server = createNetServer();
  await new Promise<void>((resolveBind, rejectBind) => {
    server.once("error", rejectBind);
    server.listen(port, "127.0.0.1", () => {
      resolveBind();
    });
  });
  await new Promise<void>((resolveClose) => {
    server.close(() => {
      resolveClose();
    });
  });
}

describe(
  "Real-Kernel Acceptance Gate (@ipab/web-app-sdk)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "starts a Web App via web.start, serves HTTP GET assets from the kernel bundle, and releases the port on session.stop",
      { timeout: 60_000 },
      async () => {
        const runId = randomUUID().slice(0, 8);
        const workRoot = join(packageRoot, ".test-work", `web-e2e-${runId}`);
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
          { stdio: ["ignore", "pipe", "pipe"] },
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
          expect(hostInfo.implementation.version).toBe("0.3.1-rc.0");

          const rosterJws = signCompactJws(coldRoot, "ipab-roster-v1+jws", {
            root: coldRoot.keyId,
            generation: "1",
            epoch: "1",
            members: [
              { deviceId: hostInfo.deviceId, key: hotDevice.publicJwk },
            ],
          });
          await client.trust.install({ roster: rosterJws });

          const entryCode = await bundleEntryMjs(`
import { defineWebAppMethod, runWebApp } from "@ipab/web-app-sdk";

const echo = defineWebAppMethod({
  request: { parse: (v) => v },
  response: { parse: (v) => v },
  handle: (input) => ({ echoed: input }),
});

await runWebApp({
  frontendRoot: "assets",
  handlers: { echo },
  openBrowser: false,
});
`);

          const indexHtml =
            "<!doctype html><html><body><h1>Web Kernel E2E OK</h1></body></html>";

          const files: Array<{ path: string; content: Buffer }> = [
            {
              path: "/web-e2e/.bundle.yaml",
              content: Buffer.from(
                [
                  "title: Web E2E App",
                  "description: Real-kernel E2E fixture for @ipab/web-app-sdk",
                  "entry: entry.mjs",
                  "type: type.yaml",
                  "preview: preview.json",
                  "",
                ].join("\n"),
                "utf8",
              ),
            },
            {
              path: "/web-e2e/type.yaml",
              content: Buffer.from("contentType: application/json\n", "utf8"),
            },
            {
              path: "/web-e2e/preview.json",
              content: Buffer.from(
                JSON.stringify({ title: "Web E2E App" }),
                "utf8",
              ),
            },
            { path: "/web-e2e/entry.mjs", content: entryCode },
            {
              path: "/web-e2e/assets/index.html",
              content: Buffer.from(indexHtml, "utf8"),
            },
          ];

          const changes: Change[] = [];
          for (const file of files) {
            const receipt = await client.uploadFile(file.content);
            changes.push({
              kind: "bind",
              path: file.path,
              cid: receipt.cid,
              expect: { kind: "absent" },
            });
          }

          const commit = await client.content.commit({
            expectedHead: hostInfo.headCid,
            changes,
          });
          const inspection = await client.content.inspect({
            target: { root: commit.headCid, path: "/web-e2e" },
          });
          expect(inspection.node.kind).toBe("bundle");
          const appCid = inspection.cid;

          const preVerdict = await client.trust.evaluate({
            appCid,
            deviceId: hostInfo.deviceId,
          });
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
          await client.trust.apply({ decision: decisionJws });

          const started = await client.session.start({
            appCid,
            argv: ["--app-cid", appCid],
          });
          const { sessionId } = started.process;

          const stateEvents: Process[] = [];
          const stateWaiters: Array<() => void> = [];
          sseLoop = (async () => {
            for await (const ev of client.subscribeEvents({
              topics: ["session.*"],
              sessions: [sessionId],
              lastEventId: started.cursor,
              signal: sseAbort.signal,
            })) {
              if (ev.event === "session.stateChanged") {
                stateEvents.push(ev.data);
                for (const wake of stateWaiters.splice(0)) wake();
              }
            }
          })();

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

          // 1. Trigger web.start via Kernel ABI session.request
          let startReply;
          try {
            startReply = await client.session.request({
              sessionId,
              payload: { data: b64Json({ op: "web.start" }) },
              timeoutMilliseconds: 10_000,
            });
          } catch (err) {
            const logs = await client.session.readLogs({
              sessionId,
              offset: null,
              limit: 65_536,
            });
            const stderrText = Buffer.from(logs.data, "base64url").toString(
              "utf8",
            );
            throw new Error(
              `${err instanceof Error ? err.message : String(err)}\n--- child stderr ---\n${stderrText}`,
              { cause: err },
            );
          }
          const startBody = unb64Json(startReply.data) as {
            ok: boolean;
            url?: string;
          };
          expect(startBody.ok).toBe(true);
          expect(startBody.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
          const url = new URL(startBody.url!);
          const port = Number(url.port);

          // 2. HTTP GET host shell page and bundled asset read through kernel downloadFile
          const hostResp = await fetch(url.href);
          expect(hostResp.status).toBe(200);
          const hostHtml = await hostResp.text();
          expect(hostHtml).toContain("<title>IPAB Web App</title>");
          expect(hostHtml).toContain('src="/frame/index.html"');

          const assetResp = await fetch(`${url.origin}/frame/index.html`);
          expect(assetResp.status).toBe(200);
          expect(await assetResp.text()).toBe(indexHtml);

          // 3. session.stop exits cleanly and releases the bound loopback port
          await client.session.stop({ sessionId });
          const exited = await waitForExited(5_000);
          expect(exited.state.kind).toBe("exited");
          if (exited.state.kind === "exited") {
            expect(exited.state.exit).toEqual({ kind: "code", code: 0 });
          }

          await assertPortReleased(port);
        } finally {
          sseAbort.abort();
          if (sseLoop) {
            await sseLoop.catch(() => {});
          }
          if (daemon.exitCode === null && daemon.signalCode === null) {
            daemon.kill("SIGTERM");
            await new Promise<void>((resolveExit) => {
              const timer = setTimeout(() => {
                if (daemon.exitCode === null && daemon.signalCode === null) {
                  daemon.kill("SIGKILL");
                }
                resolveExit();
              }, 3_000);
              daemon.once("exit", () => {
                clearTimeout(timer);
                resolveExit();
              });
            });
          }
          await rm(workRoot, { recursive: true, force: true }).catch(() => {});
          if (
            daemonStderr.length > 0 &&
            daemon.exitCode &&
            daemon.exitCode !== 0
          ) {
            console.error(daemonStderr.join(""));
          }
        }
      },
    );
  },
);
