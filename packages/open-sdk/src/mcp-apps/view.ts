import {
  connectMcpAppView,
  createEmbeddedSessionHostBridge,
  type CreateEmbeddedSessionHostBridgeOptions,
  type EmbeddedSessionHostBridge,
  type EmbedMcpAppSessionHandle,
  type McpAppDocumentLike,
  type McpAppHostContext,
  type McpAppInfo,
  type McpAppModelContextParams,
  type McpAppToolCallResult,
  type McpAppViewClient,
  type McpAppWindowLike,
} from "@ipab/mcp-apps-sdk/view";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  OpenDeriveResult,
  OpenSessionMeta,
  OpenSessionState,
  OpenSessionStatus,
  OpenSubmitOutcome,
} from "../session.js";
import { cloneToolArguments } from "../tool-data.js";

export type {
  CallToolResult,
  ImageContent,
} from "@modelcontextprotocol/sdk/types.js";

export {
  connectMcpAppView,
  MCP_APPS_PROTOCOL_VERSION,
  McpAppRpcError,
  type ConnectMcpAppViewOptions,
  type EmbeddedSessionHostBridge,
  type EmbeddedSessionTransport,
  type EmbedSessionHandle,
  type McpAppDocumentLike,
  type McpAppHostCapabilities,
  type McpAppHostContext,
  type McpAppInfo,
  type McpAppMessageEventLike,
  type McpAppModelContextParams,
  type McpAppParentTargetLike,
  type McpAppPoller,
  type McpAppPollingOptions,
  type McpAppReadResourceResult,
  type McpAppSizeChangedParams,
  type McpAppToolCallResult,
  type McpAppViewClient,
  type McpAppWindowLike,
} from "@ipab/mcp-apps-sdk/view";

export {
  bootViewer,
  type BootViewerOptions,
  type ViewerBundleInfo,
  type ViewerRuntime,
  type ViewerSessionMeta,
  type ViewerViewContainer,
  type ViewerViewMount,
} from "@ipab/viewer-sdk/view";

export type {
  OpenDeriveResult,
  OpenSessionMeta,
  OpenSessionStatus,
  OpenSubmitOutcome,
};

export type OpenSessionViewState<Model> = OpenSessionState<Model>;

export interface EditorViewContainer {
  textContent: string | null;
}

export class OpenViewSyncError extends Error {
  readonly result: CallToolResult;

  constructor(result: CallToolResult, cause: unknown) {
    super("Operator completed, but session state could not be refreshed", {
      cause,
    });
    this.name = "OpenViewSyncError";
    this.result = result;
  }
}

type McpOptions = Extract<
  CreateEmbeddedSessionHostBridgeOptions,
  { handle: EmbedMcpAppSessionHandle }
>;
type BoundMcpOptions = Omit<McpOptions, "parentView"> & {
  readonly parentView?: never;
};
export type OpenEmbeddedSessionHostBridgeOptions =
  BoundMcpOptions | Exclude<CreateEmbeddedSessionHostBridgeOptions, McpOptions>;

function isMcpEmbed(
  options: OpenEmbeddedSessionHostBridgeOptions,
): options is BoundMcpOptions {
  return options.handle.uiKind === "mcp-app";
}

/** Browser-side Editor runtime speaking exclusively over MCP Apps postMessage. */
export interface EditorViewRuntime<Model> {
  readonly current: OpenSessionViewState<Model>;
  readonly hostContext: McpAppHostContext;
  subscribe(listener: (state: OpenSessionViewState<Model>) => void): () => void;
  subscribeHostContext(
    listener: (context: McpAppHostContext) => void,
  ): () => void;
  scheduleModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly debounceMs?: number },
  ): Promise<void>;
  createEmbeddedSessionHostBridge(
    options: OpenEmbeddedSessionHostBridgeOptions,
  ): EmbeddedSessionHostBridge;
  query(name: string, input?: Record<string, unknown>): Promise<CallToolResult>;
  apply(
    operator: string,
    input: Record<string, unknown>,
  ): Promise<CallToolResult>;
  derive(): Promise<OpenDeriveResult>;
  submit(options?: {
    readonly expectedBundleCid?: string;
  }): Promise<OpenSubmitOutcome>;
  close(): Promise<void>;
}

export type EditorViewMount<Model, Container = EditorViewContainer> = (
  container: Container,
  runtime: EditorViewRuntime<Model>,
) => void | (() => void);

export interface BootEditorViewOptions<Model, Container = EditorViewContainer> {
  readonly appInfo: McpAppInfo;
  readonly container: Container;
  readonly mount: EditorViewMount<Model, Container>;
  readonly window?: McpAppWindowLike;
  readonly document?: McpAppDocumentLike;
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly debounceMs?: number;
  readonly fallbackPollIntervalMs?: number;
}

export interface BootedEditorView<Model> {
  readonly client: McpAppViewClient;
  readonly runtime: EditorViewRuntime<Model>;
  destroy(): void;
}

function parseJsonToolResult<T>(result: McpAppToolCallResult, tool: string): T {
  const firstText = result.content.find(
    (entry): entry is { type: "text"; text: string } =>
      entry.type === "text" && typeof entry.text === "string",
  );
  if (!firstText) {
    throw new Error(`Tool "${tool}" returned no JSON text content`);
  }
  return JSON.parse(firstText.text) as T;
}

function normalizeCallToolResult(result: McpAppToolCallResult): CallToolResult {
  return result;
}

/**
 * Boot an Editor MCP App view inside an iframe over `connectMcpAppView`.
 * Never accesses raw Kernel IPC or Node APIs.
 */
export async function bootEditorView<Model, Container = EditorViewContainer>(
  options: BootEditorViewOptions<Model, Container>,
): Promise<BootedEditorView<Model>> {
  const listeners = new Set<(state: OpenSessionViewState<Model>) => void>();
  const hostContextListeners = new Set<(ctx: McpAppHostContext) => void>();
  let hostContext: McpAppHostContext = {};

  const client = await connectMcpAppView({
    appInfo: options.appInfo,
    ...(options.window !== undefined ? { window: options.window } : {}),
    ...(options.document !== undefined ? { document: options.document } : {}),
    ...(options.targetOrigin !== undefined
      ? { targetOrigin: options.targetOrigin }
      : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    ...(options.debounceMs !== undefined
      ? { modelContextDebounceMs: options.debounceMs }
      : {}),
    onHostContextChanged(ctx) {
      hostContext = { ...hostContext, ...ctx };
      for (const listener of [...hostContextListeners]) {
        try {
          listener(hostContext);
        } catch {
          // Isolate listener failures.
        }
      }
    },
  });

  hostContext = client.hostContext;

  let currentState = parseJsonToolResult<OpenSessionViewState<Model>>(
    await client.callTool("session_state", {}),
    "session_state",
  );

  function setState(next: OpenSessionViewState<Model>): void {
    currentState = next;
    for (const listener of [...listeners]) {
      try {
        listener(currentState);
      } catch {
        // Isolate view listener failures.
      }
    }
  }

  async function refreshState(): Promise<OpenSessionViewState<Model>> {
    const res = await client.callTool("session_state", {});
    const next = parseJsonToolResult<OpenSessionViewState<Model>>(
      res,
      "session_state",
    );
    setState(next);
    return next;
  }

  const poller =
    options.fallbackPollIntervalMs !== undefined &&
    options.fallbackPollIntervalMs > 0
      ? client.startPolling({
          intervalMs: options.fallbackPollIntervalMs,
          toolName: "session_state",
          args: {},
          onData(res) {
            const next = parseJsonToolResult<OpenSessionViewState<Model>>(
              res,
              "session_state",
            );
            setState(next);
          },
        })
      : null;

  const runtime: EditorViewRuntime<Model> = {
    get current() {
      return currentState;
    },
    get hostContext() {
      return hostContext;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeHostContext(listener) {
      hostContextListeners.add(listener);
      return () => {
        hostContextListeners.delete(listener);
      };
    },
    scheduleModelContext(params, schedOptions) {
      return client.scheduleModelContext(params, schedOptions);
    },
    createEmbeddedSessionHostBridge(bridgeOptions) {
      if (isMcpEmbed(bridgeOptions)) {
        return createEmbeddedSessionHostBridge({
          ...bridgeOptions,
          parentView: client,
        });
      }
      return createEmbeddedSessionHostBridge(bridgeOptions);
    },
    async query(name, input) {
      const args = cloneToolArguments(input ?? {});
      const res = await client.callTool(name, args);
      return normalizeCallToolResult(res);
    },
    async apply(operator, input) {
      const args = cloneToolArguments(input);
      const raw = await client.callTool(operator, args);
      const toolResult = normalizeCallToolResult(raw);
      try {
        await refreshState();
      } catch (error) {
        throw new OpenViewSyncError(toolResult, error);
      }
      return toolResult;
    },
    async derive() {
      const raw = await client.callTool("derive", {});
      const result = parseJsonToolResult<OpenDeriveResult>(raw, "derive");
      await refreshState();
      return result;
    },
    async submit(submitOptions) {
      const args =
        submitOptions?.expectedBundleCid !== undefined
          ? { expectedBundleCid: submitOptions.expectedBundleCid }
          : {};
      const raw = await client.callTool("submit", args);
      const result = parseJsonToolResult<OpenSubmitOutcome>(raw, "submit");
      await refreshState();
      return result;
    },
    async close() {
      await client.callTool("close", {});
      await refreshState();
    },
  };

  const unmount = options.mount(options.container, runtime);

  return {
    client,
    runtime,
    destroy() {
      poller?.stop();
      if (typeof unmount === "function") {
        unmount();
      }
      client.close();
    },
  };
}
