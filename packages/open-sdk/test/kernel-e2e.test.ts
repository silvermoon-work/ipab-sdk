import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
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
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
  });
  const first = built.outputFiles[0];
  if (!first) {
    throw new Error("esbuild produced no output");
  }
  return Buffer.from(first.contents);
}

async function readStreamUtf8(
  stream: AsyncIterable<Uint8Array | Buffer>,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function sendMcpRequest(
  client: KernelClient,
  sessionId: string,
  id: number,
  method: string,
  params?: Record<string, unknown>,
): Promise<{
  jsonrpc: string;
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}> {
  let resp;
  try {
    resp = await client.session.request({
      sessionId,
      payload: {
        data: b64Json({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
      },
      timeoutMilliseconds: 15_000,
    });
  } catch (err) {
    const logs = await client.session.readLogs({
      sessionId,
      offset: null,
      limit: 65_536,
    });
    const stderrText = Buffer.from(logs.data, "base64url").toString("utf8");
    throw new Error(
      `${err instanceof Error ? err.message : String(err)}\n--- child stderr ---\n${stderrText}`,
      { cause: err },
    );
  }
  return unb64Json(resp.data) as {
    jsonrpc: string;
    id: number;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

async function initializeMcp(
  client: KernelClient,
  sessionId: string,
): Promise<void> {
  const initResp = await sendMcpRequest(client, sessionId, 1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "kernel-e2e", version: "1.0.0" },
  });
  expect(initResp.error).toBeUndefined();
  expect(initResp.result).toBeDefined();
  await client.session.notify({
    sessionId,
    payload: {
      data: b64Json({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    },
  });
}

async function stopAndWaitForExit(
  client: KernelClient,
  sessionId: string,
  startCursor: string,
): Promise<Process> {
  const abort = new AbortController();
  const stateEvents: Process[] = [];
  const waiters: Array<() => void> = [];

  const loop = (async () => {
    for await (const ev of client.subscribeEvents({
      topics: ["session.*"],
      sessions: [sessionId],
      lastEventId: startCursor,
      signal: abort.signal,
    })) {
      if (ev.event === "session.stateChanged") {
        stateEvents.push(ev.data);
        for (const wake of waiters.splice(0)) wake();
      }
    }
  })();

  try {
    await client.session.stop({ sessionId });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const found = stateEvents.find((p) => p.state.kind === "exited");
      if (found !== undefined) return found;
      await Promise.race([
        new Promise<void>((r) => waiters.push(r)),
        new Promise<void>((r) => setTimeout(r, 50)),
      ]);
    }
    throw new Error("Timed out waiting for session exited state");
  } finally {
    abort.abort();
    await loop.catch(() => {});
  }
}

describe(
  "Real-Kernel Acceptance Gate (@ipab/mcp-apps-sdk, @ipab/viewer-sdk, @ipab/open-sdk)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "verifies MCP initialize/tool/asset read, Viewer query, Editor derive + readback + CAS submit, and clean session.stop against live ipab-kernel@0.3.1-rc.1",
      { timeout: 90_000 },
      async () => {
        const runId = randomUUID().slice(0, 8);
        const workRoot = join(packageRoot, ".test-work", `open-e2e-${runId}`);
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

        try {
          const client = new KernelClient({ stateDir });
          await waitForDaemonReady(client, 10_000);
          const hostInfo = await client.kernel.inspect();
          expect(hostInfo.implementation.version).toBe("0.3.1-rc.1");

          const rosterJws = signCompactJws(coldRoot, "ipab-roster-v1+jws", {
            root: coldRoot.keyId,
            generation: "1",
            epoch: "1",
            members: [
              { deviceId: hostInfo.deviceId, key: hotDevice.publicJwk },
            ],
          });
          await client.trust.install({ roster: rosterJws });

          let decisionCounter = 0;
          const approveApp = async (appCid: string): Promise<void> => {
            decisionCounter += 1;
            const verdict = await client.trust.evaluate({
              appCid,
              deviceId: hostInfo.deviceId,
            });
            const decisionJws = signCompactJws(
              hotDevice,
              "ipab-decision-v1+jws",
              {
                root: coldRoot.keyId,
                epoch: verdict.epoch,
                appCid,
                deviceId: null,
                action: "approve",
                counter: String(decisionCounter),
                barrier: verdict.barrier,
              },
            );
            await client.trust.apply({ decision: decisionJws });
          };

          const commitFiles = async (
            expectedHead: string,
            files: Array<{ path: string; content: Buffer }>,
          ): Promise<string> => {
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
            const res = await client.content.commit({ expectedHead, changes });
            return res.headCid;
          };

          // --- 1. Build all 3 app bundles + 2 document bundles ---
          const mcpViewHtml =
            "<!doctype html><html><body><p>MCP View Asset OK</p></body></html>";

          const mcpEntryCode = await bundleEntryMjs(`
import { z } from "zod";
import { createMcpAppServer, startMcpApp } from "@ipab/mcp-apps-sdk";

await startMcpApp({
  createServer: (ctx) =>
    createMcpAppServer(
      {
        name: "kernel-mcp-e2e",
        version: "1.0.0",
        views: [
          {
            resourceUri: "ui://demo/main.html",
            name: "Main View",
            assetEntry: "resources/ui/main.html",
          },
        ],
        tools: [
          {
            name: "echo",
            description: "Echo input message",
            inputSchema: z.object({ message: z.string() }),
            handler: ({ message }) => ({
              content: [{ type: "text", text: "echo:" + message }],
              structuredContent: { echoed: message },
            }),
          },
        ],
      },
      { readAppAsset: ctx.readAppAsset },
    ),
});
`);

          const viewerEntryCode = await bundleEntryMjs(`
import { z } from "zod";
import { defineViewer, readViewerFile, runViewer } from "@ipab/viewer-sdk";

const noteType = { contentType: "application/json" };

const noteViewer = defineViewer({
  name: "note-viewer",
  version: "1.0.0",
  model: z.object({ title: z.string(), body: z.string() }),
  codecs: [
    {
      type: noteType,
      async load(bundle) {
        const bytes = await readViewerFile(await bundle.readFile("C#/%20literal.json"), 1024 * 1024);
        return JSON.parse(new TextDecoder().decode(bytes));
      },
    },
  ],
  queries: {
    get_note: {
      description: "Read loaded note",
      input: z.object({}).strict(),
      execute: (model) => ({
        content: [{ type: "text", text: JSON.stringify(model) }],
        structuredContent: model,
      }),
    },
  },
  views: [],
});

await runViewer({ viewer: noteViewer });
`);

          const editorEntryCode = await bundleEntryMjs(`
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineEditor, runEditor } from "@ipab/open-sdk";

const noteType = { contentType: "application/json" };

async function readAllBytes(stream) {
  const reader = stream.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

const noteEditor = defineEditor({
  name: "note-editor",
  version: "1.0.0",
  model: z.object({ title: z.string(), body: z.string() }),
  codecs: [
    {
      type: noteType,
      async load(bundle) {
        const stream = await bundle.readFile("C#/%20literal.json");
        const bytes = await readAllBytes(stream);
        return JSON.parse(new TextDecoder().decode(bytes));
      },
      save(model) {
        return {
          files: {
            "C#/%20literal.json": new TextEncoder().encode(JSON.stringify(model)),
            "C#/ literal.json": new TextEncoder().encode("{}"),
          },
        };
      },
    },
  ],
  queries: {
    get_note: {
      description: "Read note model",
      input: z.object({}).strict(),
      execute: (model) => ({
        content: [{ type: "text", text: JSON.stringify(model) }],
        structuredContent: model,
      }),
    },
  },
  operators: {
    set_body: {
      description: "Update note body",
      input: z.object({ body: z.string() }).strict(),
      apply: (model, input) => ({
        model: { ...model, body: input.body },
        result: { content: [{ type: "text", text: input.body }] },
      }),
    },
  },
  views: [],
});

await runEditor({
  editor: noteEditor,
  createDerive: (ctx) => async ({ patch }) => {
    const info = await ctx.kernel.client.kernel.inspect({ signal: ctx.kernel.signal });
    const dir = "/derived/" + randomUUID().slice(0, 8);
    const changes = [];
    const baseFiles = [
      {
        path: dir + "/.bundle.yaml",
        bytes: Buffer.from("title: Derived Note\\ndescription: Derived E2E bundle\\nentry: 'C#/%20literal.json'\\ntype: type.yaml\\npreview: preview.json\\n", "utf8"),
      },
      {
        path: dir + "/type.yaml",
        bytes: Buffer.from("contentType: application/json\\n", "utf8"),
      },
      {
        path: dir + "/preview.json",
        bytes: Buffer.from(JSON.stringify({ title: "Derived Note" }), "utf8"),
      },
    ];
    for (const f of baseFiles) {
      const r = await ctx.kernel.client.uploadFile(f.bytes, { signal: ctx.kernel.signal });
      changes.push({ kind: "bind", path: f.path, cid: r.cid, expect: { kind: "absent" } });
    }
    for (const [relPath, bytes] of Object.entries(patch.files ?? {})) {
      const r = await ctx.kernel.client.uploadFile(Buffer.from(bytes), { signal: ctx.kernel.signal });
      changes.push({ kind: "bind", path: dir + "/" + relPath, cid: r.cid, expect: { kind: "absent" } });
    }
    const committed = await ctx.kernel.client.content.commit({
      expectedHead: info.headCid,
      changes,
    });
    const inspected = await ctx.kernel.client.content.inspect({
      target: { root: committed.headCid, path: dir },
    });
    return { bundleCid: inspected.cid };
  },
  createSubmit: (ctx) => async ({ baseCid, bundleCid }) => {
    const info = await ctx.kernel.client.kernel.inspect({ signal: ctx.kernel.signal });
    try {
      const committed = await ctx.kernel.client.content.commit({
        expectedHead: info.headCid,
        changes: [
          {
            kind: "bind",
            path: "/docs/editor-note",
            cid: bundleCid,
            expect: { kind: "equal", cid: baseCid },
          },
        ],
      });
      return {
        status: "submitted",
        bundleCid,
        headCid: committed.headCid,
        path: "/docs/editor-note",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        status: "conflict",
        baseCid,
        bundleCid,
        headCid: info.headCid,
        path: "/docs/editor-note",
        reason: "CAS_CONFLICT: " + msg,
      };
    }
  },
});
`);

          let headCid = await commitFiles(hostInfo.headCid, [
            // MCP App bundle
            {
              path: "/apps/mcp-e2e/.bundle.yaml",
              content: Buffer.from(
                "title: MCP E2E\ndescription: MCP E2E app\nentry: entry.mjs\ntype: type.yaml\npreview: preview.json\n",
                "utf8",
              ),
            },
            {
              path: "/apps/mcp-e2e/type.yaml",
              content: Buffer.from("contentType: application/json\n", "utf8"),
            },
            {
              path: "/apps/mcp-e2e/preview.json",
              content: Buffer.from(JSON.stringify({ title: "MCP" }), "utf8"),
            },
            { path: "/apps/mcp-e2e/entry.mjs", content: mcpEntryCode },
            {
              path: "/apps/mcp-e2e/resources/ui/main.html",
              content: Buffer.from(mcpViewHtml, "utf8"),
            },
            // Viewer App bundle
            {
              path: "/apps/viewer-e2e/.bundle.yaml",
              content: Buffer.from(
                "title: Viewer E2E\ndescription: Viewer E2E app\nentry: entry.mjs\ntype: type.yaml\npreview: preview.json\n",
                "utf8",
              ),
            },
            {
              path: "/apps/viewer-e2e/type.yaml",
              content: Buffer.from("contentType: application/json\n", "utf8"),
            },
            {
              path: "/apps/viewer-e2e/preview.json",
              content: Buffer.from(JSON.stringify({ title: "Viewer" }), "utf8"),
            },
            { path: "/apps/viewer-e2e/entry.mjs", content: viewerEntryCode },
            // Editor App bundle
            {
              path: "/apps/editor-e2e/.bundle.yaml",
              content: Buffer.from(
                "title: Editor E2E\ndescription: Editor E2E app\nentry: entry.mjs\ntype: type.yaml\npreview: preview.json\n",
                "utf8",
              ),
            },
            {
              path: "/apps/editor-e2e/type.yaml",
              content: Buffer.from("contentType: application/json\n", "utf8"),
            },
            {
              path: "/apps/editor-e2e/preview.json",
              content: Buffer.from(JSON.stringify({ title: "Editor" }), "utf8"),
            },
            { path: "/apps/editor-e2e/entry.mjs", content: editorEntryCode },
            // Viewer document bundle
            {
              path: "/docs/viewer-note/.bundle.yaml",
              content: Buffer.from(
                "title: Viewer Note\ndescription: Viewer E2E document\nentry: 'C#/%20literal.json'\ntype: type.yaml\npreview: preview.json\n",
                "utf8",
              ),
            },
            {
              path: "/docs/viewer-note/type.yaml",
              content: Buffer.from("contentType: application/json\n", "utf8"),
            },
            {
              path: "/docs/viewer-note/preview.json",
              content: Buffer.from(
                JSON.stringify({ title: "Viewer Note" }),
                "utf8",
              ),
            },
            {
              path: "/docs/viewer-note/C#/%20literal.json",
              content: Buffer.from(
                JSON.stringify({ title: "Hello Kernel", body: "Read-only" }),
                "utf8",
              ),
            },
            // Editor document bundle
            {
              path: "/docs/editor-note/.bundle.yaml",
              content: Buffer.from(
                "title: Editor Note\ndescription: Editor E2E document\nentry: 'C#/%20literal.json'\ntype: type.yaml\npreview: preview.json\n",
                "utf8",
              ),
            },
            {
              path: "/docs/editor-note/type.yaml",
              content: Buffer.from("contentType: application/json\n", "utf8"),
            },
            {
              path: "/docs/editor-note/preview.json",
              content: Buffer.from(
                JSON.stringify({ title: "Editor Note" }),
                "utf8",
              ),
            },
            {
              path: "/docs/editor-note/C#/%20literal.json",
              content: Buffer.from(
                JSON.stringify({ title: "Draft 1", body: "Initial" }),
                "utf8",
              ),
            },
          ]);

          const inspectCid = async (path: string): Promise<string> => {
            const inspected = await client.content.inspect({
              target: { root: headCid, path },
            });
            expect(inspected.node.kind).toBe("bundle");
            return inspected.cid;
          };

          const mcpAppCid = await inspectCid("/apps/mcp-e2e");
          const viewerAppCid = await inspectCid("/apps/viewer-e2e");
          const editorAppCid = await inspectCid("/apps/editor-e2e");
          const viewerDocCid = await inspectCid("/docs/viewer-note");
          const editorDocCid = await inspectCid("/docs/editor-note");

          await approveApp(mcpAppCid);
          await approveApp(viewerAppCid);
          await approveApp(editorAppCid);

          // === Scenario 1: @ipab/mcp-apps-sdk (initialize + tools/call + resources/read asset) ===
          {
            const started = await client.session.start({
              appCid: mcpAppCid,
              argv: ["--app-cid", mcpAppCid],
            });
            const { sessionId } = started.process;
            await initializeMcp(client, sessionId);

            const toolResp = await sendMcpRequest(
              client,
              sessionId,
              2,
              "tools/call",
              { name: "echo", arguments: { message: "kernel-abi-1" } },
            );
            expect(toolResp.error).toBeUndefined();
            expect(toolResp.result?.["structuredContent"]).toEqual({
              echoed: "kernel-abi-1",
            });

            const resResp = await sendMcpRequest(
              client,
              sessionId,
              3,
              "resources/read",
              { uri: "ui://demo/main.html" },
            );
            expect(resResp.error).toBeUndefined();
            const contents = resResp.result?.["contents"] as Array<{
              uri: string;
              text?: string;
            }>;
            expect(contents[0]?.text).toBe(mcpViewHtml);

            const exited = await stopAndWaitForExit(
              client,
              sessionId,
              started.cursor,
            );
            expect(exited.state).toMatchObject({
              kind: "exited",
              exit: { kind: "code", code: 0 },
            });
          }

          // === Scenario 2: @ipab/viewer-sdk (real kernel bundle read + viewer query) ===
          {
            const started = await client.session.start({
              appCid: viewerAppCid,
              argv: [viewerDocCid, "--app-cid", viewerAppCid],
            });
            const { sessionId } = started.process;
            await initializeMcp(client, sessionId);

            const queryResp = await sendMcpRequest(
              client,
              sessionId,
              2,
              "tools/call",
              { name: "get_note", arguments: {} },
            );
            expect(queryResp.error).toBeUndefined();
            expect(queryResp.result?.["structuredContent"]).toEqual({
              title: "Hello Kernel",
              body: "Read-only",
            });

            const exited = await stopAndWaitForExit(
              client,
              sessionId,
              started.cursor,
            );
            expect(exited.state).toMatchObject({
              kind: "exited",
              exit: { kind: "code", code: 0 },
            });
          }

          // === Scenario 3: @ipab/open-sdk (Editor mutate + derive + readback + CAS submit + CAS conflict) ===
          {
            const started = await client.session.start({
              appCid: editorAppCid,
              argv: [editorDocCid, "--app-cid", editorAppCid],
            });
            const { sessionId } = started.process;
            await initializeMcp(client, sessionId);

            // Mutate model
            const mutateResp = await sendMcpRequest(
              client,
              sessionId,
              2,
              "tools/call",
              {
                name: "set_body",
                arguments: { body: "Updated via Kernel E2E" },
              },
            );
            expect(mutateResp.error).toBeUndefined();
            expect(mutateResp.result?.["isError"]).not.toBe(true);

            // Derive new Bundle CID in real kernel content store
            const deriveResp = await sendMcpRequest(
              client,
              sessionId,
              3,
              "tools/call",
              { name: "derive", arguments: {} },
            );
            expect(deriveResp.error).toBeUndefined();
            expect(deriveResp.result?.["isError"]).not.toBe(true);
            const deriveOut = deriveResp.result?.["structuredContent"] as {
              status: string;
              bundleCid: string;
            };
            expect(deriveOut.status).toBe("derived");
            expect(deriveOut.bundleCid).toBeTruthy();
            expect(deriveOut.bundleCid).not.toBe(editorDocCid);

            // Readback derived bundle directly from real ipab-kernel
            const readbackDownload = await client.downloadFile({
              target: {
                root: deriveOut.bundleCid,
                path: "/C#/%20literal.json",
              },
            });
            const readbackJson = JSON.parse(
              await readStreamUtf8(readbackDownload.stream),
            ) as { title: string; body: string };
            expect(readbackJson).toEqual({
              title: "Draft 1",
              body: "Updated via Kernel E2E",
            });
            const spaceDownload = await client.downloadFile({
              target: { root: deriveOut.bundleCid, path: "/C#/ literal.json" },
            });
            expect(await readStreamUtf8(spaceDownload.stream)).toBe("{}");

            // CAS submit with matching expectedBundleCid succeeds
            const submitResp = await sendMcpRequest(
              client,
              sessionId,
              4,
              "tools/call",
              {
                name: "submit",
                arguments: { expectedBundleCid: deriveOut.bundleCid },
              },
            );
            expect(submitResp.error).toBeUndefined();
            expect(submitResp.result?.["isError"]).not.toBe(true);
            const submitOut = submitResp.result?.["structuredContent"] as {
              status: string;
              bundleCid: string;
              reason?: string;
            };
            expect(submitOut.reason).toBeUndefined();
            expect(submitOut).toMatchObject({
              status: "submitted",
              bundleCid: deriveOut.bundleCid,
            });

            // Verify live kernel namespace head points /docs/editor-note to derivedCid
            const updatedHost = await client.kernel.inspect();
            headCid = updatedHost.headCid;
            const liveEditorDocCid = await inspectCid("/docs/editor-note");
            expect(liveEditorDocCid).toBe(deriveOut.bundleCid);

            // Second edit + derive + concurrent external update triggers real CAS conflict
            await sendMcpRequest(client, sessionId, 5, "tools/call", {
              name: "set_body",
              arguments: { body: "Stale CAS edit" },
            });
            const derive2Resp = await sendMcpRequest(
              client,
              sessionId,
              6,
              "tools/call",
              { name: "derive", arguments: {} },
            );
            const derive2Out = derive2Resp.result?.["structuredContent"] as {
              bundleCid: string;
            };
            // External concurrent write to /docs/editor-note so editor's baseCid is stale
            const currentHost = await client.kernel.inspect();
            const extNoteUpload = await client.uploadFile(
              Buffer.from(
                JSON.stringify({ title: "External", body: "Concurrent write" }),
                "utf8",
              ),
            );
            const extCommitted = await client.content.commit({
              expectedHead: currentHost.headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/docs/editor-note/C#/%20literal.json",
                  cid: extNoteUpload.cid,
                  expect: { kind: "any" },
                },
              ],
            });
            headCid = extCommitted.headCid;
            const externalEditorDocCid = await inspectCid("/docs/editor-note");
            expect(externalEditorDocCid).not.toBe(deriveOut.bundleCid);

            const conflictResp = await sendMcpRequest(
              client,
              sessionId,
              7,
              "tools/call",
              {
                name: "submit",
                arguments: { expectedBundleCid: derive2Out.bundleCid },
              },
            );
            expect(conflictResp.error).toBeUndefined();
            const conflictOut = conflictResp.result?.["structuredContent"] as {
              status: string;
              reason?: string;
            };
            expect(conflictOut.status).toBe("conflict");
            expect(conflictOut.reason).toContain("CAS_CONFLICT");

            // Namespace target remains untouched (still externalEditorDocCid) after CAS conflict
            const afterConflictHost = await client.kernel.inspect();
            headCid = afterConflictHost.headCid;
            expect(await inspectCid("/docs/editor-note")).toBe(
              externalEditorDocCid,
            );

            const exited = await stopAndWaitForExit(
              client,
              sessionId,
              started.cursor,
            );
            expect(exited.state).toMatchObject({
              kind: "exited",
              exit: { kind: "code", code: 0 },
            });
          }
        } finally {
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
