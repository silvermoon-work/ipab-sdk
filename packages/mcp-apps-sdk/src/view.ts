export {
  createEmbeddedSessionHostBridge,
  type CreateEmbeddedSessionHostBridgeOptions,
  type EmbeddedSessionBridgeError,
  type EmbeddedSessionBridgeErrorCode,
  type EmbeddedSessionClosedEvent,
  type EmbeddedSessionContainerLike,
  type EmbeddedSessionDocumentLike,
  type EmbeddedSessionHostBridge,
  type EmbeddedSessionIframeContentWindowLike,
  type EmbeddedSessionIframeLike,
  type EmbeddedSessionIframeStyleLike,
  type EmbeddedSessionMediaQueryListLike,
  type EmbeddedSessionReadyEvent,
  type EmbeddedSessionResizeObserverConstructorLike,
  type EmbeddedSessionResizeObserverEntryLike,
  type EmbeddedSessionResizeObserverLike,
  type EmbeddedSessionSecurityPolicyViolationEventLike,
  type EmbeddedSessionSizeChangedEvent,
  type EmbeddedSessionTransport,
  type EmbeddedSessionWindowLike,
} from "./embedded-session-host.js";
export {
  DEFAULT_EMBED_AUTO_HEIGHT_SIZING,
  DEFAULT_EMBED_CONTROL_PARAMS,
  DEFAULT_EMBED_LIMITS_CONFIG,
  EMBEDDED_SESSION_HOST_INFO,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
  IPAB_EMBED_SHELL_PROTOCOL,
  normalizeEmbedSessionOpenRequest,
  resolveEmbedControlParams,
  resolveEmbedDetachRequest,
  resolveEmbedEventsRequest,
  resolveEmbedLimitsConfig,
  resolveEmbedSizingPolicy,
  type EmbedAttachMode,
  type EmbedAutoHeightSizingPolicy,
  type EmbedContainerDimensions,
  type EmbedControlEvent,
  type EmbedControlParams,
  type EmbedControlParamsInput,
  type EmbedDegradedReason,
  type EmbedDetachDirtyPolicy,
  type EmbedDetachOutcome,
  type EmbedDetachRequest,
  type EmbedDetachResult,
  type EmbedDetachSpec,
  type EmbedDisplayMode,
  type EmbeddedContainerDimensionsWire,
  type EmbeddedHostContextPayload,
  type EmbeddedSessionFrameState,
  type EmbedErrorCode,
  type EmbedEventsRequest,
  type EmbedEventsResponse,
  type EmbedEventsSpec,
  type EmbedFixedSizingPolicy,
  type EmbedHeadlessSessionHandle,
  type EmbedJsonRpcError,
  type EmbedJsonRpcRequest,
  type EmbedJsonRpcResponse,
  type EmbedLimitsConfig,
  type EmbedMcpAppSessionHandle,
  type EmbedRpcRequest,
  type EmbedRpcResponse,
  type EmbedSessionAttachRequest,
  type EmbedSessionAttachSpec,
  type EmbedSessionHandle,
  type EmbedSessionHandleBase,
  type EmbedSessionOpenRequest,
  type EmbedSessionOpenSpec,
  type EmbedSessionSnapshot,
  type EmbedSessionStatus,
  type EmbedSessionStatusReason,
  type EmbedSessionStatusReasonCode,
  type EmbedSessionStatusReasonSource,
  type EmbedSessionTargetRequest,
  type EmbedSessionTargetSpec,
  type EmbedSessionViewSpec,
  type EmbedShellChildMessage,
  type EmbedShellParentMessage,
  type EmbedSizingPolicy,
  type EmbedSizingPolicyInput,
  type EmbedTheme,
  type EmbedUiKind,
  type EmbedWebAppSessionHandle,
  type EmbedWidthPolicy,
  type McpAppIpabHostExtension,
} from "./embedded-session-types.js";
export {
  connectEmbeddedView,
  createEmbeddedViewHost,
  detectEmbeddedViewSupport,
  EMBEDDED_VIEW_PROTOCOL,
  type ConnectEmbeddedViewOptions,
  type CreateEmbeddedViewHostOptions,
  type EmbeddedViewChildDocumentLike,
  type EmbeddedViewChildErrorEventLike,
  type EmbeddedViewChildRejectionEventLike,
  type EmbeddedViewChildWindowLike,
  type EmbeddedViewClient,
  type EmbeddedViewContainerLike,
  type EmbeddedViewDocumentLike,
  type EmbeddedViewHost,
  type EmbeddedViewHostState,
  type EmbeddedViewHostStatus,
  type EmbeddedViewIframeContentWindowLike,
  type EmbeddedViewIframeLike,
  type EmbeddedViewMountParams,
  type EmbeddedViewResizeObserverLike,
  type EmbeddedViewStyleLike,
  type EmbeddedViewSupportResult,
  type EmbeddedViewSupportStatus,
  type EmbeddedViewWindowLike,
} from "./embedded-view-host.js";
import type { McpAppIpabHostExtension } from "./embedded-session-types.js";
import {
  isRecord,
  McpAppRpcError,
  ViewContext,
  viewContexts,
} from "./view-context.js";
export { McpAppRpcError };
const viewBrand = Symbol("McpAppViewClient");

export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;

export interface McpAppInfo {
  readonly name: string;
  readonly version: string;
}

export interface McpAppContainerDimensions {
  readonly width?: number;
  readonly height?: number;
  readonly maxHeight?: number;
}

export interface McpAppHostContext {
  readonly theme?: string;
  readonly displayMode?: string;
  readonly availableDisplayModes?: readonly string[];
  readonly containerDimensions?: McpAppContainerDimensions;
  readonly ipab?: McpAppIpabHostExtension;
  readonly styles?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface McpAppHostCapabilities {
  readonly [key: string]: unknown;
}

export type McpAppToolCallResult = CallToolResult;

export interface McpAppReadResourceResult {
  readonly contents?: readonly Record<string, unknown>[];
  readonly _meta?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface McpAppModelContextParams {
  readonly content?: readonly {
    readonly type: "text";
    readonly text: string;
  }[];
  readonly structuredContent?: Record<string, unknown>;
}

export interface McpAppSizeChangedParams {
  readonly width?: number;
  readonly height?: number;
}

export interface McpAppPollingOptions {
  readonly intervalMs?: number;
  readonly toolName: string;
  readonly args?: Record<string, unknown>;
  readonly onData: (result: McpAppToolCallResult) => void;
  readonly onError?: (error: unknown) => void;
}

export interface McpAppPoller {
  refresh(): Promise<void>;
  stop(): void;
}

export interface McpAppMessageEventLike {
  readonly data: unknown;
  readonly source: unknown;
}

export interface McpAppParentTargetLike {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface McpAppWindowLike {
  readonly parent: McpAppParentTargetLike;
  addEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
}

export interface McpAppDocumentLike {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface ConnectMcpAppViewOptions {
  readonly appInfo: McpAppInfo;
  readonly appCapabilities?: Record<string, unknown>;
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly modelContextDebounceMs?: number;
  readonly window?: McpAppWindowLike;
  readonly document?: McpAppDocumentLike;
  readonly onToolInput?: (params: Record<string, unknown>) => void;
  readonly onToolInputPartial?: (params: Record<string, unknown>) => void;
  readonly onToolResult?: (params: Record<string, unknown>) => void;
  readonly onToolCancelled?: (params: Record<string, unknown>) => void;
  readonly onHostContextChanged?: (params: McpAppHostContext) => void;
  readonly onTeardown?: (params: Record<string, unknown>) => void;
}

export interface McpAppViewClient {
  readonly [viewBrand]: true;
  readonly hostContext: McpAppHostContext;
  readonly hostCapabilities: McpAppHostCapabilities;
  readonly closed: boolean;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { readonly timeoutMs?: number },
  ): Promise<McpAppToolCallResult>;
  readResource(
    uri: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<McpAppReadResourceResult>;
  updateModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly timeoutMs?: number; readonly debounceMs?: number },
  ): Promise<void>;
  scheduleModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly debounceMs?: number },
  ): Promise<void>;
  sendMessage(
    text: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<void>;
  notifySizeChanged(params: McpAppSizeChangedParams): void;
  startPolling(options: McpAppPollingOptions): McpAppPoller;
  close(): void;
}

interface PendingRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export async function connectMcpAppView(
  options: ConnectMcpAppViewOptions,
): Promise<McpAppViewClient> {
  const globals = globalThis as unknown as {
    readonly window?: McpAppWindowLike;
    readonly document?: McpAppDocumentLike;
  };
  const resolvedWin = options.window ?? globals.window;
  const doc = options.document ?? globals.document;
  if (!resolvedWin) {
    throw new Error("MCP App view requires a browser window.");
  }
  const win: McpAppWindowLike = resolvedWin;
  const targetOrigin = options.targetOrigin ?? "*";
  const defaultTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const defaultDebounceMs = options.modelContextDebounceMs ?? 150;

  let nextId = 1;
  let isClosed = false;
  let hostContext: McpAppHostContext = {};
  let hostCapabilities: McpAppHostCapabilities = {};
  const context = new ViewContext(sendRequest);
  let closing = false;
  const pending = new Map<number | string, PendingRequest>();
  const activePollers = new Set<() => void>();

  function post(message: Record<string, unknown>): void {
    win.parent.postMessage(message, targetOrigin);
  }

  function sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = defaultTimeoutMs,
  ): Promise<unknown> {
    if (isClosed || closing) {
      return Promise.reject(new Error("MCP App view is closed"));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `MCP App request "${method}" timed out after ${String(timeoutMs)}ms`,
          ),
        );
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        post({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(
          error instanceof Error ? error : new Error("Failed to post request"),
        );
      }
    });
  }

  function freeze(reason: Error): void {
    closing = true;
    context.stop(reason);
    for (const stopPoller of [...activePollers]) {
      stopPoller();
    }
    activePollers.clear();
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      pending.delete(id);
    }
  }

  function cleanup(reason: Error): void {
    if (isClosed) return;
    isClosed = true;
    freeze(reason);
    context.dispose();
    win.removeEventListener("message", onMessage);
  }

  function onMessage(event: McpAppMessageEventLike): void {
    if (closing || event.source !== win.parent) return;
    const data = event.data;
    if (!isRecord(data) || data["jsonrpc"] !== "2.0") return;

    const method = data["method"];
    const hasId = "id" in data && data["id"] !== undefined;

    if (hasId && typeof method !== "string") {
      const id = data["id"];
      if (typeof id !== "number" && typeof id !== "string") return;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      const rpcError = data["error"];
      if ("error" in data && (!isRecord(rpcError) || "result" in data)) {
        entry.reject(new Error("Invalid JSON-RPC response"));
      } else if (isRecord(rpcError)) {
        const code =
          typeof rpcError["code"] === "number" ? rpcError["code"] : -32603;
        const message =
          typeof rpcError["message"] === "string"
            ? rpcError["message"]
            : "JSON-RPC error";
        entry.reject(new McpAppRpcError(code, message, rpcError["data"]));
      } else {
        entry.resolve(data["result"]);
      }
      return;
    }

    if (typeof method !== "string") return;
    const params = isRecord(data["params"]) ? data["params"] : {};

    if (hasId) {
      const id = data["id"];
      if (typeof id !== "number" && typeof id !== "string") return;
      if (method === "ping") {
        post({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "ui/resource-teardown") {
        const reason = new Error("MCP App view torn down");
        freeze(reason);
        const children = context.teardown(
          typeof params["reason"] === "string" ? params["reason"] : undefined,
        );
        try {
          options.onTeardown?.(params);
        } catch {
          // Teardown acknowledgement must still be sent.
        }
        void children.then(() => {
          try {
            post({ jsonrpc: "2.0", id, result: {} });
          } catch {
            // The parent may have already removed this frame.
          } finally {
            cleanup(reason);
          }
        });
      }
      return;
    }

    switch (method) {
      case "ui/notifications/tool-input-partial":
        options.onToolInputPartial?.(params);
        break;
      case "ui/notifications/tool-input":
        options.onToolInput?.(params);
        break;
      case "ui/notifications/tool-result":
        options.onToolResult?.(params);
        break;
      case "ui/notifications/tool-cancelled":
        options.onToolCancelled?.(params);
        break;
      case "ui/notifications/host-context-changed":
        hostContext = { ...hostContext, ...params };
        options.onHostContextChanged?.(params);
        break;
      default:
        break;
    }
  }

  win.addEventListener("message", onMessage);

  try {
    const initResult = await sendRequest("ui/initialize", {
      protocolVersion: MCP_APPS_PROTOCOL_VERSION,
      appInfo: {
        name: options.appInfo.name,
        version: options.appInfo.version,
      },
      appCapabilities: options.appCapabilities ?? {},
    });
    if (isRecord(initResult)) {
      if (isRecord(initResult["hostContext"])) {
        hostContext = { ...initResult["hostContext"] };
      }
      if (isRecord(initResult["hostCapabilities"])) {
        hostCapabilities = { ...initResult["hostCapabilities"] };
      }
    }
    post({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
  } catch (error) {
    cleanup(
      error instanceof Error ? error : new Error("MCP App initialize failed"),
    );
    throw error;
  }

  async function callTool(
    name: string,
    args: Record<string, unknown> = {},
    callOptions?: { readonly timeoutMs?: number },
  ): Promise<McpAppToolCallResult> {
    const result = await sendRequest(
      "tools/call",
      {
        name,
        arguments: args,
      },
      callOptions?.timeoutMs,
    );
    if (!isRecord(result) || !Array.isArray(result["content"])) {
      throw new Error("Invalid native tool result returned by host");
    }
    return result as McpAppToolCallResult;
  }

  async function readResource(
    uri: string,
    callOptions?: { readonly timeoutMs?: number },
  ): Promise<McpAppReadResourceResult> {
    const result = await sendRequest(
      "resources/read",
      { uri },
      callOptions?.timeoutMs,
    );
    return isRecord(result) ? result : {};
  }

  function notifySizeChanged(params: McpAppSizeChangedParams): void {
    if (closing) return;
    const payload: Record<string, unknown> = {
      ...(params.width !== undefined ? { width: params.width } : {}),
      ...(params.height !== undefined ? { height: params.height } : {}),
    };
    post({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: payload,
    });
  }

  function startPolling(pollOptions: McpAppPollingOptions): McpAppPoller {
    const intervalMs = pollOptions.intervalMs ?? 1500;
    const toolName = pollOptions.toolName;
    const args = pollOptions.args ?? {};
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: Promise<void> | undefined;

    function clearTimer(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }

    function scheduleNext(): void {
      clearTimer();
      if (stopped || doc?.visibilityState === "hidden") return;
      timer = setTimeout(() => {
        timer = undefined;
        void pollOnce();
      }, intervalMs);
    }

    function pollOnce(): Promise<void> {
      if (stopped) return Promise.resolve();
      if (inFlight) return inFlight;
      clearTimer();
      const task = callTool(toolName, args)
        .then(
          (result) => {
            if (!stopped) {
              pollOptions.onData(result);
            }
          },
          (error: unknown) => {
            if (!stopped) {
              pollOptions.onError?.(error);
            }
          },
        )
        .finally(() => {
          inFlight = undefined;
          scheduleNext();
        });
      inFlight = task;
      return task;
    }

    function onVisibilityChange(): void {
      if (doc?.visibilityState === "hidden") {
        clearTimer();
      } else {
        void pollOnce();
      }
    }

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      clearTimer();
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      activePollers.delete(stop);
    };

    if (!closing) {
      doc?.addEventListener("visibilitychange", onVisibilityChange);
      activePollers.add(stop);
      scheduleNext();
    } else {
      stopped = true;
    }

    return {
      refresh: () => pollOnce(),
      stop,
    };
  }

  const client: McpAppViewClient = {
    [viewBrand]: true,
    get hostContext() {
      return hostContext;
    },
    get hostCapabilities() {
      return hostCapabilities;
    },
    get closed() {
      return closing;
    },
    callTool,
    readResource,
    updateModelContext: (params, options) =>
      context.update(params, options?.timeoutMs, options?.debounceMs),
    scheduleModelContext: (params, options) =>
      context.update(
        params,
        undefined,
        options?.debounceMs ?? defaultDebounceMs,
      ),
    sendMessage: (text, options) => context.message(text, options?.timeoutMs),
    notifySizeChanged,
    startPolling,
    close() {
      cleanup(new Error("MCP App view closed"));
    },
  };
  viewContexts.set(client, context);
  return client;
}
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
