import { Readable } from "node:stream";
import {
  decodePayloadBytes,
  encodePayloadBytes,
  MAX_PAYLOAD_BYTES,
  type KernelAppContext,
  type KernelClient,
  type Payload,
} from "@ipab/app-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createMcpKernelApp,
  defineMcpApp,
  MCP_APPS_EXTENSION_ID,
} from "../src/index.js";

const TEST_APP_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function encodeJson(value: unknown): Payload {
  return encodePayloadBytes(UTF8_ENCODER.encode(JSON.stringify(value)));
}

function decodeJson(payload: Payload): Record<string, unknown> {
  return JSON.parse(UTF8_DECODER.decode(decodePayloadBytes(payload))) as Record<
    string,
    unknown
  >;
}

function createFakeContext(options?: {
  readonly argv?: readonly string[];
  readonly files?: Readonly<Record<string, Uint8Array>>;
  readonly emit?: (payload: Payload) => Promise<void>;
}): {
  readonly ctx: KernelAppContext;
  readonly ac: AbortController;
  readonly emitted: Payload[];
  readonly downloadMock: ReturnType<typeof vi.fn>;
} {
  const ac = new AbortController();
  const emitted: Payload[] = [];
  const files = options?.files ?? {};

  const downloadMock = vi.fn(
    (request: {
      readonly target: { readonly root: string | null; readonly path: string };
      readonly signal?: AbortSignal;
    }) => {
      const normalized = request.target.path.replace(/^\/+/, "");
      const data = files[normalized];
      if (!data) {
        return Promise.reject(new Error(`Not found: ${request.target.path}`));
      }
      return Promise.resolve({
        stream: Readable.from([Buffer.from(data)]),
        contentLength: data.byteLength,
      });
    },
  );

  const client = {
    downloadFile: downloadMock,
  } as unknown as KernelClient;

  const ctx: KernelAppContext = {
    client,
    argv: options?.argv ?? [],
    signal: ac.signal,
    emit:
      options?.emit ??
      ((payload: Payload) => {
        emitted.push(payload);
        return Promise.resolve();
      }),
  };

  return { ctx, ac, emitted, downloadMock };
}

async function initializeMcp(
  app: ReturnType<typeof createMcpKernelApp>,
  ctx: KernelAppContext,
): Promise<Record<string, unknown>> {
  const initReply = await app.request(
    ctx,
    encodeJson({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {
          extensions: {
            [MCP_APPS_EXTENSION_ID]: { mimeTypes: ["text/html"] },
          },
        },
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    }),
  );
  await app.notify?.(
    ctx,
    encodeJson({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
  );
  return decodeJson(initReply);
}

describe(
  "TC-01: createMcpKernelApp Kernel ABI 1.0.0 transport",
  { tags: ["unit"] },
  () => {
    it("validates configuration options eagerly", () => {
      expect(() => createMcpKernelApp({})).toThrow(/exactly one/);
      const mcpApp = defineMcpApp({
        serverInfo: { name: "x", version: "1.0.0" },
        views: [],
        tools: [],
      });
      expect(() =>
        createMcpKernelApp({
          mcpApp,
          createServer: () => new McpServer({ name: "y", version: "1.0.0" }),
        }),
      ).toThrow(/exactly one/);
      expect(() => createMcpKernelApp({ mcpApp, requestTimeoutMs: 0 })).toThrow(
        /requestTimeoutMs/,
      );
      expect(() =>
        createMcpKernelApp({ mcpApp, maxConcurrentRequests: 0 }),
      ).toThrow(/maxConcurrentRequests/);
      expect(() =>
        createMcpKernelApp({ mcpApp, shutdownTimeoutMs: 0 }),
      ).toThrow(/shutdownTimeoutMs/);
      expect(() => createMcpKernelApp({ mcpApp, appCid: "bad-cid" })).toThrow(
        /valid CID/,
      );
    });

    it("handles full MCP initialize, tools/list, tools/call, and resources/read over Kernel request/notify", async () => {
      const html = UTF8_ENCODER.encode("<html>hello-mcp</html>");
      const { ctx, downloadMock } = createFakeContext({
        argv: ["--app-cid", TEST_APP_CID],
        files: { "resources/mcp/view.html": html },
      });

      const mcpApp = defineMcpApp({
        serverInfo: { name: "kernel-mcp", version: "0.2.0" },
        views: [
          {
            resourceUri: "ui://demo/view",
            name: "DemoView",
            assetEntry: "view.html",
          },
        ],
        tools: [
          {
            name: "echo",
            description: "Echo message",
            inputSchema: z.object({ text: z.string() }),
            viewUri: "ui://demo/view",
            handler: (input) => {
              const { text } = input as { text: string };
              return { content: [{ type: "text", text: `echo:${text}` }] };
            },
          },
        ],
      });

      const app = createMcpKernelApp({ mcpApp });
      const initResult = await initializeMcp(app, ctx);
      expect(initResult.id).toBe(0);
      expect(initResult.result).toBeDefined();

      const listReply = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", id: "list-1", method: "tools/list" }),
        ),
      );
      expect(listReply.id).toBe("list-1");
      expect(
        (listReply.result as { tools: { name: string }[] }).tools[0]?.name,
      ).toBe("echo");

      const callReply = decodeJson(
        await app.request(
          ctx,
          encodeJson({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "echo", arguments: { text: "hi" } },
          }),
        ),
      );
      expect(callReply.id).toBe(2);
      expect(
        (callReply.result as { content: { text: string }[] }).content[0]?.text,
      ).toBe("echo:hi");

      const readReply = decodeJson(
        await app.request(
          ctx,
          encodeJson({
            jsonrpc: "2.0",
            id: 3,
            method: "resources/read",
            params: { uri: "ui://demo/view" },
          }),
        ),
      );
      expect(readReply.id).toBe(3);
      expect(
        (readReply.result as { contents: { text: string }[] }).contents[0]
          ?.text,
      ).toBe("<html>hello-mcp</html>");
      expect(downloadMock).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { root: TEST_APP_CID, path: "/resources/mcp/view.html" },
          signal: expect.any(AbortSignal) as AbortSignal,
        }),
      );

      await app.stop?.(ctx);
      await app.stop?.(ctx); // idempotent
    });

    it("supports out-of-order concurrent requests and distinguishes numeric vs string IDs", async () => {
      const { ctx } = createFakeContext();
      let resolveSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        resolveSlow = resolve;
      });

      const mcpApp = defineMcpApp({
        serverInfo: { name: "concurrent-mcp", version: "0.2.0" },
        views: [],
        tools: [
          {
            name: "slow",
            description: "Slow tool",
            inputSchema: z.object({ label: z.string() }),
            handler: async (input) => {
              const { label } = input as { label: string };
              await slowGate;
              return { content: [{ type: "text", text: `slow:${label}` }] };
            },
          },
          {
            name: "fast",
            description: "Fast tool",
            inputSchema: z.object({ label: z.string() }),
            handler: (input) => {
              const { label } = input as { label: string };
              return { content: [{ type: "text", text: `fast:${label}` }] };
            },
          },
        ],
      });

      const app = createMcpKernelApp({ mcpApp });
      await initializeMcp(app, ctx);

      // Same textual representation "1" vs numeric 1 must not collide
      const slowPromise = app.request(
        ctx,
        encodeJson({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "slow", arguments: { label: "num" } },
        }),
      );
      const fastPromise = app.request(
        ctx,
        encodeJson({
          jsonrpc: "2.0",
          id: "1",
          method: "tools/call",
          params: { name: "fast", arguments: { label: "str" } },
        }),
      );

      const fastReply = decodeJson(await fastPromise);
      expect(fastReply.id).toBe("1");
      expect(
        (fastReply.result as { content: { text: string }[] }).content[0]?.text,
      ).toBe("fast:str");

      // Duplicate in-flight numeric id 1 is rejected with -32600
      const dupReply = decodeJson(
        await app.request(
          ctx,
          encodeJson({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
          }),
        ),
      );
      expect(dupReply.id).toBe(1);
      expect((dupReply.error as { code: number }).code).toBe(-32600);

      resolveSlow();
      const slowReply = decodeJson(await slowPromise);
      expect(slowReply.id).toBe(1);
      expect(
        (slowReply.result as { content: { text: string }[] }).content[0]?.text,
      ).toBe("slow:num");

      await app.stop?.(ctx);
    });

    it("enforces maxConcurrentRequests and requestTimeoutMs", async () => {
      const { ctx } = createFakeContext();
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const mcpApp = defineMcpApp({
        serverInfo: { name: "limits-mcp", version: "0.2.0" },
        views: [],
        tools: [
          {
            name: "hang",
            description: "Hangs until released",
            inputSchema: z.object({}),
            handler: async () => {
              await gate;
              return { content: [{ type: "text", text: "ok" }] };
            },
          },
        ],
      });

      const app = createMcpKernelApp({
        mcpApp,
        maxConcurrentRequests: 1,
        requestTimeoutMs: 60,
      });
      await initializeMcp(app, ctx);

      const first = app.request(
        ctx,
        encodeJson({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "hang", arguments: {} },
        }),
      );

      // Second request exceeds maxConcurrentRequests = 1
      const overflow = decodeJson(
        await app.request(
          ctx,
          encodeJson({
            jsonrpc: "2.0",
            id: 11,
            method: "tools/list",
          }),
        ),
      );
      expect(overflow.id).toBe(11);
      expect((overflow.error as { code: number }).code).toBe(-32000);

      // First request times out after 60ms
      const timedOut = decodeJson(await first);
      expect(timedOut.id).toBe(10);
      expect((timedOut.error as { code: number }).code).toBe(-32000);
      expect((timedOut.error as { message: string }).message).toMatch(
        /timed out/i,
      );

      releaseFirst();
      await app.stop?.(ctx);
    });

    it("rejects malformed request/notify payloads and post-stop requests", async () => {
      const { ctx } = createFakeContext();
      const mcpApp = defineMcpApp({
        serverInfo: { name: "validate-mcp", version: "0.2.0" },
        views: [],
        tools: [],
      });
      const app = createMcpKernelApp({ mcpApp });

      // Invalid UTF-8 / JSON -> -32700 parse error
      const badJson = decodeJson(
        await app.request(ctx, {
          data: Buffer.from("{not-json", "utf8").toString("base64"),
        }),
      );
      expect((badJson.error as { code: number }).code).toBe(-32700);

      // Non-object JSON -> -32600 invalid request
      const arrJson = decodeJson(await app.request(ctx, encodeJson([1, 2])));
      expect((arrJson.error as { code: number }).code).toBe(-32600);

      // Missing id / notification sent to request() -> -32600
      const notifAsReq = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", method: "notifications/initialized" }),
        ),
      );
      expect((notifAsReq.error as { code: number }).code).toBe(-32600);

      // Bad notify payloads are ignored safely without throwing
      await expect(
        app.notify?.(ctx, {
          data: Buffer.from("{bad", "utf8").toString("base64"),
        }),
      ).resolves.toBeUndefined();
      await expect(
        app.notify?.(ctx, encodeJson({ jsonrpc: "2.0", id: 1, method: "x" })),
      ).resolves.toBeUndefined();

      // After stop, requests return -32000 and notify is a no-op
      await app.stop?.(ctx);
      const afterStop = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
        ),
      );
      expect(afterStop.id).toBe(99);
      expect((afterStop.error as { code: number }).code).toBe(-32000);
      await expect(
        app.notify?.(
          ctx,
          encodeJson({ jsonrpc: "2.0", method: "notifications/initialized" }),
        ),
      ).resolves.toBeUndefined();
    });

    it("handles initialization failures, aborted signals, and notify batches cleanly", async () => {
      const diagnostics: string[] = [];
      const app = createMcpKernelApp({
        createServer: () => {
          throw new Error("boom-init");
        },
        onDiagnostic: (m) => diagnostics.push(m),
      });

      const { ctx, ac } = createFakeContext();
      const failed = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        ),
      );
      expect((failed.error as { code: number }).code).toBe(-32603);
      expect((failed.error as { message: string }).message).toContain(
        "boom-init",
      );

      // notify with batch array and with init failure
      await app.notify?.(ctx, encodeJson([]));
      await app.notify?.(
        ctx,
        encodeJson({ jsonrpc: "2.0", method: "notifications/initialized" }),
      );
      expect(diagnostics.some((d) => d.includes("batch"))).toBe(true);
      expect(diagnostics.some((d) => d.includes("boom-init"))).toBe(true);

      // aborted signal rejects immediately
      ac.abort(new Error("cancelled"));
      const abortedReply = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        ),
      );
      expect((abortedReply.error as { code: number }).code).toBe(-32000);
    });

    it("enforces maxConcurrentRequests, requestTimeoutMs with retired-ID isolation, and MAX_PAYLOAD_BYTES guard", async () => {
      const diagnostics: string[] = [];
      const { ctx } = createFakeContext();
      let releaseHang!: () => void;
      const hangGate = new Promise<void>((resolve) => {
        releaseHang = resolve;
      });

      const mcpApp = defineMcpApp({
        serverInfo: { name: "limits-mcp", version: "0.2.0" },
        views: [],
        tools: [
          {
            name: "hang",
            description: "Hangs until released",
            inputSchema: z.object({}),
            handler: async () => {
              await hangGate;
              return { content: [{ type: "text", text: "late" }] };
            },
          },
          {
            name: "huge",
            description: "Returns >64KiB payload",
            inputSchema: z.object({}),
            handler: () => ({
              content: [
                { type: "text", text: "x".repeat(MAX_PAYLOAD_BYTES + 1024) },
              ],
            }),
          },
        ],
      });

      const app = createMcpKernelApp({
        mcpApp,
        maxConcurrentRequests: 1,
        requestTimeoutMs: 40,
        onDiagnostic: (msg) => diagnostics.push(msg),
      });
      await initializeMcp(app, ctx);

      // Start one hanging request (fills concurrency slot 1/1)
      const p1 = app.request(
        ctx,
        encodeJson({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "hang", arguments: {} },
        }),
      );

      // Second concurrent request exceeds maxConcurrentRequests -> -32000
      const overflowReply = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
        ),
      );
      expect((overflowReply.error as { code: number }).code).toBe(-32000);

      // Wait for p1 to time out
      const timeoutReply = decodeJson(await p1);
      expect(timeoutReply.id).toBe(10);
      expect((timeoutReply.error as { code: number }).code).toBe(-32000);
      expect((timeoutReply.error as { message: string }).message).toContain(
        "timed out",
      );

      // Release hung handler — late response must be dropped cleanly
      releaseHang();
      await new Promise((r) => setTimeout(r, 20));
      expect(diagnostics.some((d) => d.includes("late timed-out"))).toBe(true);

      // Oversized response returns JSON-RPC -32001 instead of crashing L0
      const hugeReply = decodeJson(
        await app.request(
          ctx,
          encodeJson({
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: { name: "huge", arguments: {} },
          }),
        ),
      );
      expect(hugeReply.id).toBe(12);
      expect((hugeReply.error as { code: number }).code).toBe(-32001);

      await app.stop?.(ctx);
    });

    it("rejects invalid UTF-8, malformed JSON, JSON-RPC batches, and non-request frames cleanly", async () => {
      const diagnostics: string[] = [];
      const { ctx } = createFakeContext();
      const mcpApp = defineMcpApp({
        serverInfo: { name: "invalid-mcp", version: "0.2.0" },
        views: [],
        tools: [],
      });
      const app = createMcpKernelApp({
        mcpApp,
        onDiagnostic: (msg) => diagnostics.push(msg),
      });

      // Invalid UTF-8
      const badUtf8 = decodeJson(
        await app.request(
          ctx,
          encodePayloadBytes(new Uint8Array([0xff, 0xfe])),
        ),
      );
      expect((badUtf8.error as { code: number }).code).toBe(-32700);

      // Malformed JSON
      const badJson = decodeJson(
        await app.request(
          ctx,
          encodePayloadBytes(UTF8_ENCODER.encode("{not-json")),
        ),
      );
      expect((badJson.error as { code: number }).code).toBe(-32700);

      // JSON-RPC batch array rejected
      const batch = decodeJson(
        await app.request(
          ctx,
          encodeJson([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
        ),
      );
      expect((batch.error as { code: number }).code).toBe(-32600);

      // Notification sent via request() rejected
      const notifViaRequest = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", method: "notifications/initialized" }),
        ),
      );
      expect((notifViaRequest.error as { code: number }).code).toBe(-32600);

      // Invalid notify frame logged to diagnostic without throwing
      await app.notify?.(
        ctx,
        encodePayloadBytes(UTF8_ENCODER.encode("not-json")),
      );
      await app.notify?.(
        ctx,
        encodeJson({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
      );
      expect(diagnostics.length).toBeGreaterThanOrEqual(2);

      await app.stop?.(ctx);
    });

    it("forwards server-initiated notifications via ctx.emit and drains pending requests on stop", async () => {
      const { ctx, emitted } = createFakeContext();
      const onStop = vi.fn();
      let serverRef: McpServer | undefined;

      const app = createMcpKernelApp({
        createServer: () => {
          const s = new McpServer(
            { name: "custom-mcp", version: "0.2.0" },
            { capabilities: { logging: {} } },
          );
          s.registerTool("wait", { description: "waits" }, async () => {
            await new Promise((r) => setTimeout(r, 500));
            return { content: [{ type: "text", text: "done" }] };
          });
          serverRef = s;
          return s;
        },
        onStop,
      });

      await initializeMcp(app, ctx);

      // Server-initiated notification emits over ctx.emit
      await serverRef?.server.sendLoggingMessage({
        level: "info",
        data: "hello-emit",
      });
      expect(emitted.length).toBeGreaterThanOrEqual(1);
      const emittedMsg = decodeJson(emitted[0]!);
      expect(emittedMsg.method).toBe("notifications/message");

      // In-flight request is drained with -32000 when stop() is called
      const pendingPromise = app.request(
        ctx,
        encodeJson({
          jsonrpc: "2.0",
          id: 50,
          method: "tools/call",
          params: { name: "wait", arguments: {} },
        }),
      );

      await app.stop?.(ctx);
      expect(onStop).toHaveBeenCalledTimes(1);

      const drained = decodeJson(await pendingPromise);
      expect(drained.id).toBe(50);
      expect((drained.error as { code: number }).code).toBe(-32000);

      // Requests after stop return -32000
      const afterStop = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", id: 51, method: "tools/list" }),
        ),
      );
      expect((afterStop.error as { code: number }).code).toBe(-32000);

      // Notifications after stop are ignored
      await app.notify?.(
        ctx,
        encodeJson({ jsonrpc: "2.0", method: "notifications/initialized" }),
      );
    });

    it("handles 65450-byte ASCII id boundary without hanging and serves subsequent normal requests", async () => {
      const { ctx } = createFakeContext();
      const mcpApp = defineMcpApp({
        serverInfo: { name: "id-boundary-mcp", version: "0.2.0" },
        views: [],
        tools: [
          {
            name: "echo",
            description: "x".repeat(400),
            inputSchema: z.object({}),
            handler: () => ({ content: [{ type: "text", text: "ok" }] }),
          },
        ],
      });
      const app = createMcpKernelApp({ mcpApp });
      await initializeMcp(app, ctx);

      // 65,450-byte ASCII id produces a 65,497-byte tools/list request (< 65,536 MAX_PAYLOAD_BYTES)
      const hugeId = "a".repeat(65_450);
      const hugeIdPayload = encodeJson({
        jsonrpc: "2.0",
        id: hugeId,
        method: "tools/list",
      });
      const hugeIdBytes = Buffer.from(hugeIdPayload.data, "base64").byteLength;
      expect(hugeIdBytes).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);

      const hugeIdReplyPayload = await app.request(ctx, hugeIdPayload);
      expect(
        Buffer.from(hugeIdReplyPayload.data, "base64").byteLength,
      ).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
      const hugeIdReply = decodeJson(hugeIdReplyPayload);
      expect(hugeIdReply.id).toBeNull();
      expect((hugeIdReply.error as { code: number }).code).toBe(-32600);

      // Malformed request (missing method) carrying a 65,450-byte id also safely falls back to id: null
      const malformedHugeIdPayload = await app.request(
        ctx,
        encodeJson({ jsonrpc: "2.0", id: hugeId }),
      );
      expect(
        Buffer.from(malformedHugeIdPayload.data, "base64").byteLength,
      ).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
      const malformedHugeId = decodeJson(malformedHugeIdPayload);
      expect(malformedHugeId.id).toBeNull();
      expect((malformedHugeId.error as { code: number }).code).toBe(-32600);

      // Subsequent normal request on the same app succeeds cleanly
      const followUp = decodeJson(
        await app.request(
          ctx,
          encodeJson({ jsonrpc: "2.0", id: 200, method: "tools/list" }),
        ),
      );
      expect(followUp.id).toBe(200);
      expect(followUp.error).toBeUndefined();
      expect(
        (followUp.result as { tools: Array<{ name: string }> }).tools[0]?.name,
      ).toBe("echo");

      await app.stop?.(ctx);
    });
  },
);
