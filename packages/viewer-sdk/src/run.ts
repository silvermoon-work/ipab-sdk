import {
  getAppContext,
  IpabAbiError,
  registerShutdownHandler,
  requireOpenExtension,
  type IpabAppContext,
  type IpabChannel,
  type JsonRpcMessage,
  type ShutdownDecision,
  type ShutdownRequest,
  type ShutdownRequestReason,
} from "@ipab/app-sdk";
import {
  createIpabChannelTransport,
  IPAB_MCP_CHANNEL_NAME,
} from "@ipab/mcp-apps-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CID } from "multiformats/cid";
import { supportedTypes, type ViewerDefinition } from "./declarations.js";
import { createHostStorage } from "./host.js";
import { createAppAssetReader, createViewerMcpServer } from "./mcp-apps.js";
import {
  createViewerSession,
  type ViewerSession,
  type ViewerSessionOutcome,
} from "./session.js";
import { prepareViewerSessionShutdown } from "./shutdown-internal.js";

const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
const DRAFT_SUSPENDED_REASON =
  "存在未保存编辑，已暂存至本机恢复草稿并安全退出（未修改远端内容或确认输出）。";

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

interface ShutdownFlushAwareContext {
  waitForShutdownResponseFlush?(): Promise<void>;
}

export type { ShutdownDecision, ShutdownRequest, ShutdownRequestReason };

export type ViewerShutdownRequestHandler<Model = unknown> = (
  request: ShutdownRequest,
  session: ViewerSession<Model>,
) => Promise<ShutdownDecision | void> | ShutdownDecision | void;

export interface RunViewerOptions<Model = unknown> {
  readonly viewer: ViewerDefinition<Model>;
  /** The sole business input. Omit to parse process.argv instead. */
  readonly bundleCid?: string;
  readonly argv?: readonly string[];
  /** Optional Layer 0 context; defaults to globalThis.ipab via getAppContext(). */
  readonly context?: IpabAppContext;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
  readonly onShutdownRequest?: ViewerShutdownRequestHandler<Model>;
}

export function parseViewerInput(argv: readonly string[]): {
  bundleCid: string;
  openBrowser: boolean;
} {
  const business = argv.filter((argument) => argument !== "--no-open");
  if (business.length !== 1) {
    throw new Error(
      "Expected exactly one content Bundle CID, optionally --no-open",
    );
  }
  const bundleCid = business[0]!;
  if (bundleCid.length === 0 || bundleCid.length > 256) {
    throw new Error("Expected a valid content Bundle CID");
  }
  CID.parse(bundleCid);
  return { bundleCid, openBrowser: !argv.includes("--no-open") };
}

function isJsonRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function isJsonRpcRequest(message: JsonRpcMessage): boolean {
  return (
    message["jsonrpc"] === "2.0" &&
    typeof message["method"] === "string" &&
    message["method"].length > 0 &&
    isJsonRpcId(message["id"])
  );
}

function isJsonRpcResponse(message: JsonRpcMessage): boolean {
  return (
    message["jsonrpc"] === "2.0" &&
    typeof message["method"] !== "string" &&
    isJsonRpcId(message["id"]) &&
    ("result" in message || "error" in message)
  );
}

interface DrainingChannel {
  readonly channel: IpabChannel;
  drain(options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  setCloseReason(reason: string): void;
  dispose(): void;
}

/**
 * Wraps an IpabChannel to track in-flight JSON-RPC requests and pending sends,
 * ensuring terminal tool responses (such as close/session_suspend) are flushed
 * before the channel closes.
 */
function createDrainingChannel(rawChannel: IpabChannel): DrainingChannel {
  const inFlightIds = new Set<string | number>();
  const pendingSends = new Set<Promise<void>>();
  const drainWaiters = new Set<() => void>();
  let draining = false;
  let closeReason: string | undefined;

  function isDrained(): boolean {
    return (
      rawChannel.closed || (inFlightIds.size === 0 && pendingSends.size === 0)
    );
  }

  function notifyIfDrained(): void {
    if (!isDrained()) return;
    for (const resolve of [...drainWaiters]) {
      drainWaiters.delete(resolve);
      resolve();
    }
  }

  const unsubRawClose = rawChannel.onClose(() => {
    inFlightIds.clear();
    notifyIfDrained();
  });

  const wrapped: IpabChannel = {
    ...(rawChannel.sessionId !== undefined
      ? { sessionId: rawChannel.sessionId }
      : {}),
    get channelId() {
      return rawChannel.channelId;
    },
    get name() {
      return rawChannel.name;
    },
    get closed() {
      return rawChannel.closed;
    },
    send(message: JsonRpcMessage): Promise<void> {
      const task = rawChannel.send(message);
      const tracked = task.then(
        () => {},
        () => {},
      );
      pendingSends.add(tracked);
      void tracked.finally(() => {
        pendingSends.delete(tracked);
        if (isJsonRpcResponse(message)) {
          inFlightIds.delete(message["id"] as string | number);
        }
        notifyIfDrained();
      });
      return task;
    },
    onMessage(listener: (message: JsonRpcMessage) => void): () => void {
      return rawChannel.onMessage((message) => {
        if (isJsonRpcRequest(message)) {
          if (draining) {
            return;
          }
          const id = message["id"] as string | number;
          inFlightIds.add(id);
          try {
            listener(message);
          } catch (error) {
            inFlightIds.delete(id);
            notifyIfDrained();
            throw error;
          }
          return;
        }
        listener(message);
      });
    },
    onClose(listener: (reason?: string) => void): () => void {
      return rawChannel.onClose(listener);
    },
    close(reason?: string): Promise<void> {
      return rawChannel.close(reason ?? closeReason);
    },
  };

  return {
    channel: wrapped,
    drain(options = {}): Promise<void> {
      draining = true;
      if (isDrained() || options.signal?.aborted) {
        return Promise.resolve();
      }
      const timeoutMs = options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
      return new Promise<void>((resolve) => {
        const done = () => {
          drainWaiters.delete(done);
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        timer.unref();
        drainWaiters.add(done);
        options.signal?.addEventListener("abort", done, { once: true });
      });
    },
    setCloseReason(reason: string) {
      closeReason = reason;
    },
    dispose() {
      unsubRawClose();
      inFlightIds.clear();
      notifyIfDrained();
    },
  };
}

/** Standard unified Viewer lifecycle over the zero-port ipab.mcp channel. */
export async function runViewer<Model>(
  options: RunViewerOptions<Model>,
): Promise<ViewerSessionOutcome> {
  if (options.bundleCid !== undefined && options.argv !== undefined) {
    throw new Error("Provide bundleCid or argv, not both");
  }
  const input = parseViewerInput(
    options.bundleCid === undefined
      ? (options.argv ?? process.argv.slice(2))
      : [options.bundleCid],
  );
  options.signal?.throwIfAborted();

  const rawContext = options.context ?? getAppContext({ minAbiVersion: 1 });
  const hostContext = requireOpenExtension(rawContext);
  if (hostContext.abiVersion < 1) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      `IPAB ABI version ${String(hostContext.abiVersion)} is below required minimum version 1 for Viewer apps.`,
    );
  }
  if (!hostContext.capabilities.has("channels")) {
    throw new IpabAbiError(
      "CHANNEL_UNSUPPORTED",
      'IPAB runtime does not support the "channels" capability required for Viewer apps.',
    );
  }

  const types = await supportedTypes(options.viewer);
  await hostContext.beginOpenSession(input.bundleCid, {
    supportedTypes: types.map((type) => type.typeCid),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  let session: ViewerSession<Model> | undefined;
  let server: McpServer | undefined;
  let channel: IpabChannel | undefined;
  let draining: DrainingChannel | undefined;
  let unsubShutdown: (() => void) | undefined;
  let interruption: Promise<void> | undefined;
  const interruptController = new AbortController();
  const diagnostic = options.onDiagnostic ?? console.error;

  const disposeShutdown = () => {
    const dispose = unsubShutdown;
    unsubShutdown = undefined;
    dispose?.();
  };

  const interrupt = () => {
    const activeInterruption = (interruption ??=
      hostContext.cancelOpenSession());
    interruptController.abort();
    void activeInterruption.catch((error: unknown) => {
      diagnostic(
        error instanceof Error ? error.message : "Host cancellation failed",
      );
    });
    void session?.abort().catch((error: unknown) => {
      diagnostic(
        error instanceof Error ? error.message : "Viewer abort failed",
      );
    });
  };

  try {
    const storage = createHostStorage(hostContext);
    channel = await hostContext.openChannel(IPAB_MCP_CHANNEL_NAME, {
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    session = await createViewerSession({
      viewer: options.viewer,
      bundleCid: input.bundleCid,
      storage,
      ...(channel.sessionId !== undefined
        ? { sessionId: channel.sessionId }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      onDiagnostic: diagnostic,
    });
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    options.signal?.addEventListener("abort", interrupt, { once: true });

    const readAppAsset = createAppAssetReader(hostContext);
    server = createViewerMcpServer(options.viewer, session, { readAppAsset });
    draining = createDrainingChannel(channel);
    const transport = createIpabChannelTransport(draining.channel);

    if (options.signal?.aborted) {
      throw new IpabAbiError(
        "OPERATION_ABORTED",
        "Viewer startup was aborted before MCP transport connect.",
        { cause: options.signal.reason },
      );
    }

    let onConnectAbort: (() => void) | undefined;
    try {
      const connectPromise = server.connect(transport);
      if (options.signal) {
        const abortPromise = new Promise<never>((_, reject) => {
          onConnectAbort = () => {
            reject(
              new IpabAbiError(
                "OPERATION_ABORTED",
                "Viewer startup was aborted while connecting MCP transport.",
                { cause: options.signal!.reason },
              ),
            );
          };
          options.signal!.addEventListener("abort", onConnectAbort, {
            once: true,
          });
        });
        await Promise.race([connectPromise, abortPromise]);
      } else {
        await connectPromise;
      }
    } finally {
      if (options.signal && onConnectAbort) {
        options.signal.removeEventListener("abort", onConnectAbort);
      }
    }

    const active = session;
    const activeServer = server;
    const activeChannel = channel;
    const activeDraining = draining;
    let shutdownFinalizing: Promise<void> | undefined;
    const shutdownState = { negotiated: false };

    const unsubChannelClose = activeChannel.onClose(() => {
      void active.abort().catch((error: unknown) => {
        diagnostic(
          error instanceof Error ? error.message : "Viewer abort failed",
        );
      });
    });

    unsubShutdown = registerShutdownHandler(hostContext, async (request) => {
      let customReason: string | undefined;
      let customCode: string | undefined;
      let customFinalize: (() => Promise<void> | void) | undefined;

      if (options.onShutdownRequest) {
        const decision = await options.onShutdownRequest(request, active);
        if (decision !== undefined) {
          if (!decision.accepted) {
            return decision;
          }
          customReason = decision.reason;
          customCode = decision.code;
          customFinalize = decision.finalize;
        }
      }

      const prepared = await prepareViewerSessionShutdown(active, {
        signal: request.signal,
      });
      if (prepared.status === "rejected") {
        return {
          accepted: false,
          code: prepared.code,
          reason: prepared.reason,
        };
      }

      const defaultCode = prepared.draftSuspended
        ? "DRAFT_SUSPENDED"
        : "CLEAN_CLOSE";
      const effectiveReason =
        customReason ??
        (prepared.draftSuspended ? DRAFT_SUSPENDED_REASON : undefined);

      return {
        accepted: true,
        code: customCode ?? defaultCode,
        ...(effectiveReason !== undefined ? { reason: effectiveReason } : {}),
        finalize: async () => {
          if (isAborted(request.signal)) return;
          await customFinalize?.();
          if (isAborted(request.signal)) return;
          let releaseFinalize!: () => void;
          shutdownFinalizing = new Promise<void>((resolve) => {
            releaseFinalize = resolve;
          });
          try {
            const result = await active.negotiateShutdown({
              signal: request.signal,
            });
            if (result.status === "closed") {
              shutdownState.negotiated = true;
              unsubChannelClose();
              return;
            }
            if (result.code === "ABORTED" || isAborted(request.signal)) {
              return;
            }
            throw new Error(result.reason);
          } finally {
            if (shutdownState.negotiated) {
              const timer = setImmediate(releaseFinalize);
              timer.unref();
            } else {
              releaseFinalize();
            }
          }
        },
      };
    });

    if (activeChannel.closed) {
      void active.abort().catch((error: unknown) => {
        diagnostic(
          error instanceof Error ? error.message : "Viewer abort failed",
        );
      });
    }

    try {
      const outcome = await active.closed;
      if (shutdownFinalizing) {
        await shutdownFinalizing;
      }
      if (shutdownState.negotiated) {
        const flushAware = hostContext as ShutdownFlushAwareContext;
        if (typeof flushAware.waitForShutdownResponseFlush === "function") {
          await flushAware.waitForShutdownResponseFlush();
        }
      }
      try {
        if (outcome.status !== "closed") {
          await (interruption ?? hostContext.cancelOpenSession());
        }
      } finally {
        unsubChannelClose();
        await activeDraining.drain({ signal: interruptController.signal });
        activeDraining.setCloseReason(outcome.status);
        try {
          await activeServer.close();
          if (!activeChannel.closed) {
            await activeChannel.close(outcome.status);
          }
        } finally {
          activeDraining.dispose();
        }
      }
      if (interruption) {
        await interruption;
        return { status: "aborted" };
      }
      return outcome;
    } catch (error) {
      await hostContext.cancelOpenSession();
      throw error;
    } finally {
      disposeShutdown();
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
      options.signal?.removeEventListener("abort", interrupt);
    }
  } catch (error) {
    disposeShutdown();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    options.signal?.removeEventListener("abort", interrupt);
    draining?.dispose();
    const cleanup = await Promise.allSettled([
      session?.abort(),
      server?.close(),
      channel && !channel.closed ? channel.close("startup-failed") : undefined,
      hostContext.cancelOpenSession(),
    ]);
    const failures = cleanup
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason as unknown);
    if (failures.length) {
      throw new AggregateError(
        [error, ...failures],
        "Viewer startup and cleanup failed",
        { cause: error },
      );
    }
    throw error;
  }
}
