import {
  decodePayloadBytes,
  encodePayloadBytes,
  MAX_PAYLOAD_BYTES,
  runKernelApp,
  type KernelApp,
  type KernelAppContext,
  type Payload,
} from "@ipab/app-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  createAppAssetReader,
  parseAppCidFromArgv,
  validateAppCid,
} from "./assets.js";
import { createMcpAppServer } from "./server.js";
import {
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS,
  MAX_MCP_CONCURRENT_REQUESTS,
  type CreateMcpKernelAppOptions,
  type StartMcpAppOptions,
} from "./types.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

type JsonRpcId = string | number;

interface PendingRequest {
  readonly id: JsonRpcId;
  readonly resolve: (payload: Payload) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveMcpRuntime {
  readonly server: McpServer;
  readonly transport: Transport;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function formatRequestKey(id: JsonRpcId): string {
  return typeof id === "number" ? `n:${String(id)}` : `s:${id}`;
}

function extractResponseId(value: unknown): JsonRpcId | null {
  if (!isPlainObject(value)) {
    return null;
  }
  return isValidJsonRpcId(value["id"]) ? value["id"] : null;
}

function isJsonRpcRequest(value: unknown): value is JSONRPCMessage & {
  readonly id: JsonRpcId;
  readonly method: string;
} {
  return (
    isPlainObject(value) &&
    value["jsonrpc"] === "2.0" &&
    typeof value["method"] === "string" &&
    value["method"].length > 0 &&
    isValidJsonRpcId(value["id"])
  );
}

function isJsonRpcNotification(value: unknown): value is JSONRPCMessage {
  return (
    isPlainObject(value) &&
    value["jsonrpc"] === "2.0" &&
    typeof value["method"] === "string" &&
    value["method"].length > 0 &&
    !("id" in value)
  );
}

function isJsonRpcResponse(
  value: unknown,
): value is JSONRPCMessage & { readonly id: JsonRpcId } {
  return (
    isPlainObject(value) &&
    value["jsonrpc"] === "2.0" &&
    !("method" in value) &&
    isValidJsonRpcId(value["id"]) &&
    ("result" in value || isPlainObject(value["error"]))
  );
}

const MAX_JSON_RPC_ID_BYTES = 1024;
const MAX_JSON_RPC_ERROR_MESSAGE_BYTES = 512;

function isOversizedJsonRpcId(id: JsonRpcId): boolean {
  return (
    typeof id === "string" &&
    TEXT_ENCODER.encode(JSON.stringify(id)).byteLength > MAX_JSON_RPC_ID_BYTES
  );
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (TEXT_ENCODER.encode(text).byteLength <= maxBytes) {
    return text;
  }
  const ellipsis = "...";
  const budget = Math.max(0, maxBytes - ellipsis.length);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = TEXT_ENCODER.encode(ch).byteLength;
    if (used + chBytes > budget) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return `${out}${ellipsis}`;
}

function formatDiagnosticId(id: JsonRpcId): string {
  return truncateUtf8(JSON.stringify(id), 128);
}

function encodeJsonRpcPayload(message: unknown): Payload {
  const bytes = TEXT_ENCODER.encode(JSON.stringify(message));
  if (bytes.byteLength > MAX_PAYLOAD_BYTES) {
    throw new RangeError(
      `MCP payload size (${String(bytes.byteLength)} bytes) exceeds MAX_PAYLOAD_BYTES (${String(MAX_PAYLOAD_BYTES)} bytes).`,
    );
  }
  return encodePayloadBytes(bytes);
}

function encodeJsonRpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
): Payload {
  const safeMessage = truncateUtf8(message, MAX_JSON_RPC_ERROR_MESSAGE_BYTES);
  const primaryBytes = TEXT_ENCODER.encode(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message: safeMessage,
      },
    }),
  );
  if (primaryBytes.byteLength <= MAX_PAYLOAD_BYTES) {
    return encodePayloadBytes(primaryBytes);
  }
  const fallbackBytes = TEXT_ENCODER.encode(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: {
        code,
        message: safeMessage,
      },
    }),
  );
  if (fallbackBytes.byteLength <= MAX_PAYLOAD_BYTES) {
    return encodePayloadBytes(fallbackBytes);
  }
  return encodePayloadBytes(
    TEXT_ENCODER.encode(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: {
          code,
          message:
            "MCP error payload exceeded maximum Kernel ABI payload size.",
        },
      }),
    ),
  );
}

function decodeJsonPayload(
  payload: Payload,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string } {
  try {
    const bytes = decodePayloadBytes(payload);
    const text = TEXT_DECODER.decode(bytes);
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error ? error.message : "Invalid UTF-8 JSON payload",
    };
  }
}

function defaultDiagnostic(message: string): void {
  console.error(`[mcp-apps-sdk] ${message}`);
}

export function createMcpKernelApp(
  options: CreateMcpKernelAppOptions,
): KernelApp {
  if (
    (options.mcpApp === undefined && options.createServer === undefined) ||
    (options.mcpApp !== undefined && options.createServer !== undefined)
  ) {
    throw new Error(
      'createMcpKernelApp requires exactly one of "mcpApp" or "createServer".',
    );
  }

  const explicitAppCid =
    options.appCid !== undefined
      ? validateAppCid(options.appCid, "appCid")
      : undefined;

  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new Error("requestTimeoutMs must be a positive safe integer.");
  }

  const maxConcurrentRequests =
    options.maxConcurrentRequests ?? MAX_MCP_CONCURRENT_REQUESTS;
  if (
    !Number.isSafeInteger(maxConcurrentRequests) ||
    maxConcurrentRequests <= 0 ||
    maxConcurrentRequests > MAX_MCP_CONCURRENT_REQUESTS
  ) {
    throw new Error(
      `maxConcurrentRequests must be an integer between 1 and ${String(MAX_MCP_CONCURRENT_REQUESTS)}.`,
    );
  }

  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(shutdownTimeoutMs) ||
    shutdownTimeoutMs <= 0 ||
    shutdownTimeoutMs > DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS
  ) {
    throw new Error(
      `shutdownTimeoutMs must be an integer between 1 and ${String(DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS)}.`,
    );
  }

  const onDiagnostic = options.onDiagnostic ?? defaultDiagnostic;

  let state: "running" | "closing" | "closed" = "running";
  function isStopped(ctx: KernelAppContext): boolean {
    return state !== "running" || ctx.signal.aborted;
  }
  let initPromise: Promise<ActiveMcpRuntime> | undefined;
  let activeRuntime: ActiveMcpRuntime | undefined;
  let closePromise: Promise<void> | undefined;
  let closeNotified = false;

  const pending = new Map<string, PendingRequest>();
  const retiredIds = new Set<string>();

  function notifyTransportClose(transport: Transport | undefined): void {
    if (closeNotified || !transport) {
      return;
    }
    closeNotified = true;
    transport.onclose?.();
  }

  function drainPending(message: string): void {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.resolve(encodeJsonRpcError(entry.id, -32000, message));
    }
  }

  function createKernelTransport(ctx: KernelAppContext): Transport {
    const transport: Transport = {
      start(): Promise<void> {
        if (state !== "running") {
          notifyTransportClose(transport);
        }
        return Promise.resolve();
      },

      async send(message: JSONRPCMessage): Promise<void> {
        if (isJsonRpcResponse(message)) {
          const key = formatRequestKey(message.id);
          const entry = pending.get(key);
          if (!entry) {
            onDiagnostic(
              `Dropping ${retiredIds.has(key) ? "late timed-out" : "unmatched"} JSON-RPC response for id=${formatDiagnosticId(message.id)}.`,
            );
            return;
          }

          pending.delete(key);
          clearTimeout(entry.timer);

          const bytes = TEXT_ENCODER.encode(JSON.stringify(message));
          if (bytes.byteLength > MAX_PAYLOAD_BYTES) {
            onDiagnostic(
              `MCP response for id=${formatDiagnosticId(message.id)} (${String(bytes.byteLength)} bytes) exceeded MAX_PAYLOAD_BYTES (${String(MAX_PAYLOAD_BYTES)}).`,
            );
            entry.resolve(
              encodeJsonRpcError(
                entry.id,
                -32001,
                `MCP response payload (${String(bytes.byteLength)} bytes) exceeds maximum Kernel ABI payload size (${String(MAX_PAYLOAD_BYTES)} bytes).`,
              ),
            );
            return;
          }

          entry.resolve(encodePayloadBytes(bytes));
          return;
        }

        if (state !== "running" || ctx.signal.aborted) {
          throw new Error(
            "Cannot emit MCP message while Kernel App is closing or closed.",
          );
        }

        const encoded = encodeJsonRpcPayload(message);
        await ctx.emit(encoded);
      },

      close(): Promise<void> {
        notifyTransportClose(transport);
        return Promise.resolve();
      },
    };

    return transport;
  }

  async function initialize(ctx: KernelAppContext): Promise<ActiveMcpRuntime> {
    const { appCid, restArgv } = parseAppCidFromArgv(ctx.argv, explicitAppCid);
    const readAppAsset =
      options.readAppAsset ??
      (appCid !== undefined
        ? createAppAssetReader(ctx.client, appCid, {
            ...(options.maxAssetBytes !== undefined
              ? { maxBytes: options.maxAssetBytes }
              : {}),
            signal: ctx.signal,
          })
        : undefined);

    const server = options.createServer
      ? await options.createServer({
          kernel: ctx,
          ...(appCid !== undefined ? { appCid } : {}),
          argv: restArgv,
          ...(readAppAsset !== undefined ? { readAppAsset } : {}),
        })
      : createMcpAppServer(options.mcpApp!, {
          ...(readAppAsset !== undefined ? { readAppAsset } : {}),
        });

    const transport = createKernelTransport(ctx);

    if (state !== "running" || ctx.signal.aborted) {
      await Promise.allSettled([server.close(), transport.close()]);
      throw new Error("MCP App was stopped during initialization.");
    }

    try {
      await server.connect(transport);
    } catch (error) {
      await Promise.allSettled([server.close(), transport.close()]);
      throw error;
    }

    if (isStopped(ctx)) {
      await Promise.allSettled([server.close(), transport.close()]);
      throw new Error("MCP App was stopped while connecting transport.");
    }

    activeRuntime = { server, transport };
    return activeRuntime;
  }

  function ensureInitialized(ctx: KernelAppContext): Promise<ActiveMcpRuntime> {
    if (activeRuntime) {
      return Promise.resolve(activeRuntime);
    }
    if (!initPromise) {
      initPromise = initialize(ctx).catch((error: unknown) => {
        if (state === "running") {
          initPromise = undefined;
        }
        throw error;
      });
    }
    return initPromise;
  }

  async function shutdown(ctx: KernelAppContext): Promise<void> {
    if (closePromise) {
      return closePromise;
    }
    state = "closing";
    drainPending("MCP App is shutting down.");

    closePromise = (async () => {
      const cleanup = (async () => {
        if (initPromise) {
          await Promise.allSettled([initPromise]);
        }
        const runtime = activeRuntime;
        activeRuntime = undefined;
        if (runtime) {
          await Promise.allSettled([
            runtime.server.close(),
            runtime.transport.close(),
          ]);
        }
        if (options.onStop) {
          await Promise.allSettled([options.onStop(ctx)]);
        }
      })();

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        timeoutId = setTimeout(() => {
          onDiagnostic(
            `MCP App shutdown exceeded ${String(shutdownTimeoutMs)}ms budget.`,
          );
          resolve();
        }, shutdownTimeoutMs);
        timeoutId.unref();
      });

      try {
        await Promise.race([cleanup, timeoutPromise]);
      } finally {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
        }
        state = "closed";
      }
    })();

    return closePromise;
  }

  return {
    async request(ctx, payload): Promise<Payload> {
      const decoded = decodeJsonPayload(payload);
      if (!decoded.ok) {
        return encodeJsonRpcError(
          null,
          -32700,
          `Parse error: ${decoded.message}`,
        );
      }

      if (Array.isArray(decoded.value)) {
        return encodeJsonRpcError(
          null,
          -32600,
          "Invalid Request: JSON-RPC batch requests are not supported.",
        );
      }

      if (!isJsonRpcRequest(decoded.value)) {
        return encodeJsonRpcError(
          extractResponseId(decoded.value),
          -32600,
          "Invalid Request: expected a JSON-RPC 2.0 request with method and id.",
        );
      }

      const message = decoded.value;
      if (isOversizedJsonRpcId(message.id)) {
        return encodeJsonRpcError(
          null,
          -32600,
          `Invalid Request: JSON-RPC request id exceeds maximum allowed size (${String(MAX_JSON_RPC_ID_BYTES)} bytes).`,
        );
      }
      const key = formatRequestKey(message.id);

      if (state !== "running" || ctx.signal.aborted) {
        return encodeJsonRpcError(
          message.id,
          -32000,
          "MCP App is shutting down.",
        );
      }

      if (retiredIds.has(key)) {
        return encodeJsonRpcError(
          message.id,
          -32600,
          "Invalid Request: JSON-RPC request id was retired after timeout.",
        );
      }

      if (pending.has(key)) {
        return encodeJsonRpcError(
          message.id,
          -32600,
          "Invalid Request: duplicate in-flight JSON-RPC request id.",
        );
      }

      if (pending.size >= maxConcurrentRequests) {
        return encodeJsonRpcError(
          message.id,
          -32000,
          "Too many concurrent MCP requests.",
        );
      }

      let runtime: ActiveMcpRuntime;
      try {
        runtime = await ensureInitialized(ctx);
      } catch (error) {
        const msg =
          error instanceof Error
            ? error.message
            : "MCP App initialization failed.";
        onDiagnostic(`Initialization failed: ${msg}`);
        return encodeJsonRpcError(message.id, -32603, msg);
      }

      if (isStopped(ctx)) {
        return encodeJsonRpcError(
          message.id,
          -32000,
          "MCP App is shutting down.",
        );
      }

      if (retiredIds.has(key)) {
        return encodeJsonRpcError(
          message.id,
          -32600,
          "Invalid Request: JSON-RPC request id was retired after timeout.",
        );
      }

      if (pending.has(key)) {
        return encodeJsonRpcError(
          message.id,
          -32600,
          "Invalid Request: duplicate in-flight JSON-RPC request id.",
        );
      }

      if (pending.size >= maxConcurrentRequests) {
        return encodeJsonRpcError(
          message.id,
          -32000,
          "Too many concurrent MCP requests.",
        );
      }

      return new Promise<Payload>((resolve) => {
        const timer = setTimeout(() => {
          const entry = pending.get(key);
          if (!entry) {
            return;
          }
          pending.delete(key);
          retiredIds.add(key);
          onDiagnostic(
            `MCP request id=${JSON.stringify(message.id)} timed out after ${String(requestTimeoutMs)}ms.`,
          );
          entry.resolve(
            encodeJsonRpcError(
              message.id,
              -32000,
              `MCP request timed out after ${String(requestTimeoutMs)}ms.`,
            ),
          );
        }, requestTimeoutMs);
        timer.unref();

        pending.set(key, {
          id: message.id,
          resolve,
          timer,
        });

        try {
          runtime.transport.onmessage?.(message);
        } catch (error) {
          const entry = pending.get(key);
          if (entry) {
            pending.delete(key);
            clearTimeout(entry.timer);
            const msg =
              error instanceof Error
                ? error.message
                : "Unhandled error in MCP transport onmessage handler.";
            entry.resolve(encodeJsonRpcError(message.id, -32603, msg));
          }
        }
      });
    },

    async notify(ctx, payload): Promise<void> {
      if (state !== "running" || ctx.signal.aborted) {
        return;
      }

      const decoded = decodeJsonPayload(payload);
      if (!decoded.ok) {
        onDiagnostic(`Ignoring invalid MCP notify payload: ${decoded.message}`);
        return;
      }

      if (Array.isArray(decoded.value)) {
        onDiagnostic("Ignoring JSON-RPC batch sent over notify.");
        return;
      }

      if (
        !isJsonRpcNotification(decoded.value) &&
        !isJsonRpcResponse(decoded.value)
      ) {
        onDiagnostic(
          "Ignoring non-notification/non-response JSON-RPC message sent over notify.",
        );
        return;
      }

      let runtime: ActiveMcpRuntime;
      try {
        runtime = await ensureInitialized(ctx);
      } catch (error) {
        const msg =
          error instanceof Error
            ? error.message
            : "MCP App initialization failed.";
        onDiagnostic(`Initialization failed on notify: ${msg}`);
        return;
      }

      if (isStopped(ctx)) {
        return;
      }

      try {
        runtime.transport.onmessage?.(decoded.value);
      } catch (error) {
        onDiagnostic(
          `Unhandled error in MCP notify handler: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },

    async stop(ctx): Promise<void> {
      await shutdown(ctx);
    },
  };
}

export async function startMcpApp(options: StartMcpAppOptions): Promise<void> {
  const app = createMcpKernelApp(options);
  await runKernelApp(app);
}
